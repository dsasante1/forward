import type {
  AgentNode,
  ApiBinding,
  Checkpoint,
  CheckpointInput,
  DesignElement,
  Entity,
  EntityRelation,
  InfraEdge,
  InfraFlow,
  InfraNode,
  McpServerNode,
  ProjectTimelineEvent,
  RealtimeResource,
  SaveableElement,
  Task,
} from "forward-core";
import type { AssetInfo } from "forward-core";
import * as api from "forward-core/api";
import { blobUrlFromAsset } from "./images.js";
import type {
  AgentSnapshot,
  CanvasSource,
  ConnectionStatus,
  ElementSnapshot,
  EntitySnapshot,
  InfraSnapshot,
} from "./source.js";

/** Resolves the auth token for each request — for `forward serve`, the
 * per-session token injected into the page, wrapped in a promise. */
export type TokenProvider = () => Promise<string | null | undefined>;

/** Split a heartbeat failure into "can't reach the backend" vs "the backend
 * rejects us". `forward-core/api` throws plain Errors ending in the HTTP status
 * (`… failed: 401`), and `cfg()` throws "Not signed in …" when the token
 * provider comes back empty — both mean retrying alone won't recover, so the
 * canvas should say "sign in again" instead of "reconnecting". */
function classifyPollError(err: unknown): ConnectionStatus {
  const msg = err instanceof Error ? err.message : String(err);
  if (/failed: 40[13]$/.test(msg) || msg.includes("Not signed in")) return "auth";
  return "offline";
}

/**
 * A CanvasSource backed by Forward's REST API — in practice the local server
 * `forward serve` runs over the repository's `.forward/` directory. It speaks
 * the same `forward-core/api` contract the extension, MCP server and CLI use,
 * so an agent writing through MCP and a person editing here see each other's
 * changes.
 *
 * Freshness comes from two cooperating paths:
 *   - push: after its own write the canvas calls {@link notifyChange}, which
 *     re-runs the affected loop's fetch immediately; and
 *   - poll: every loop ticks on `pollMs`, which picks up changes made by other
 *     writers (an agent, `git pull`, a checkout).
 * Either way a loop only emits when the data actually changed, to avoid
 * clobbering an in-progress edit.
 */
export class ServerSource implements CanvasSource {
  private lastJson = "";
  private lastInfraJson = "";
  private lastEntityJson = "";
  private lastAgentJson = "";
  private lastTasksJson = "";
  private lastCheckpointsJson = "";
  private lastTimelineJson = "";
  /** Coalesce the independently subscribed infra/flow/entity reads. */
  private infraBundle?: { until: number; value: Promise<api.InfraBundle> };
  /** Connection health, driven by the primary (elements) poll loop. Optimistic
   * until the first failure so the indicator doesn't flicker on mount. */
  private status: ConnectionStatus = "online";
  private statusListeners = new Set<(status: ConnectionStatus) => void>();
  /** Live fetch loops by the resource(s) they cover, so notifyChange can
   * re-run exactly the affected loop. */
  private readonly loops = new Map<RealtimeResource, Set<() => void>>();

  constructor(
    private readonly baseUrl: string,
    private readonly projectId: string,
    private readonly getToken: TokenProvider,
    private readonly pollMs = 2000,
  ) {}

  /**
   * Wrap a poll tick so overlapping runs are skipped. With 7 poll loops per
   * canvas, firing a new request while the previous one is still in flight
   * stacks concurrent requests whenever the server is slower than pollMs —
   * a feedback loop that exhausted the server's DB pool on 2026-07-02.
   */
  private static guarded(tick: () => Promise<void>): () => void {
    let inFlight = false;
    return () => {
      if (inFlight) return;
      inFlight = true;
      void tick().finally(() => {
        inFlight = false;
      });
    };
  }

  /** Build a fresh ApiConfig with a current token for one request. */
  private async cfg(): Promise<api.ApiConfig> {
    const token = await this.getToken();
    if (!token) throw new Error("Not signed in (no token for the canvas).");
    return { baseUrl: this.baseUrl, projectId: this.projectId, token };
  }

  /** The elements loop is the connection heartbeat: it always runs, so its
   * success/failure is the single source of truth for the status indicator.
   * Other poll loops stay quiet on error to avoid the indicator flapping. */
  private setStatus(next: ConnectionStatus): void {
    if (next === this.status) return;
    this.status = next;
    for (const fn of this.statusListeners) fn(next);
  }

  subscribeStatus(onChange: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(onChange);
    onChange(this.status); // emit current state immediately
    return () => {
      this.statusListeners.delete(onChange);
    };
  }

  /**
   * Push path: something just changed this resource (typically the canvas's own
   * write) — re-run the affected loop's fetch immediately instead of waiting
   * for its next poll tick. Unknown/uncovered resources are a no-op. The ticks
   * are `guarded`, so a burst of events while a fetch is in flight collapses.
   */
  notifyChange(resource: RealtimeResource): void {
    if (resource === "infra" || resource === "flows" || resource === "entities") {
      this.infraBundle = undefined;
    }
    for (const run of this.loops.get(resource) ?? []) run();
  }

  /**
   * One /infra read shared by the infra and entity loops for 100 ms. Every
   * write below that can change /infra drops it (after the write lands), so a
   * read started before the canvas's own save is never reused after it.
   */
  private fetchInfraBundle(cfg: api.ApiConfig): Promise<api.InfraBundle> {
    const now = Date.now();
    if (this.infraBundle && this.infraBundle.until >= now) return this.infraBundle.value;
    const value = api.fetchInfraBundle(cfg);
    this.infraBundle = { until: now + 100, value };
    void value.catch(() => {
      if (this.infraBundle?.value === value) this.infraBundle = undefined;
    });
    return value;
  }

  /** Register a loop's tick under the realtime resources it refreshes. */
  private register(resources: RealtimeResource[], run: () => void): () => void {
    for (const r of resources) {
      const set = this.loops.get(r) ?? new Set<() => void>();
      set.add(run);
      this.loops.set(r, set);
    }
    return () => {
      for (const r of resources) this.loops.get(r)?.delete(run);
    };
  }

  subscribe(onChange: (elements: ElementSnapshot[]) => void): () => void {
    const tick = async () => {
      try {
        const snapshots = await this.fetchAll();
        this.setStatus("online");
        const json = JSON.stringify(snapshots);
        if (json !== this.lastJson) {
          this.lastJson = json;
          onChange(snapshots);
        }
      } catch (err) {
        this.setStatus(classifyPollError(err));
        console.warn("[server-source] poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    // Closure-local: a second subscribe must not orphan the first's interval.
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["elements", "timeline"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  subscribeInfra(onChange: (infra: InfraSnapshot) => void): () => void {
    const tick = async () => {
      try {
        const infra = await this.fetchInfra();
        const json = JSON.stringify(infra);
        if (json !== this.lastInfraJson) {
          this.lastInfraJson = json;
          onChange(infra);
        }
      } catch (err) {
        console.warn("[server-source] infra poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["infra", "flows"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  subscribeEntities(onChange: (snapshot: EntitySnapshot) => void): () => void {
    const tick = async () => {
      try {
        const snapshot = await this.fetchInfraBundle(await this.cfg());
        const entities = { entities: snapshot.entities, relations: snapshot.relations };
        const json = JSON.stringify(entities);
        if (json !== this.lastEntityJson) {
          this.lastEntityJson = json;
          onChange(entities);
        }
      } catch (err) {
        console.warn("[server-source] entities poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["entities"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  subscribeAgents(onChange: (snapshot: AgentSnapshot) => void): () => void {
    const tick = async () => {
      try {
        const snapshot = await api.fetchAgents(await this.cfg());
        const json = JSON.stringify(snapshot);
        if (json !== this.lastAgentJson) {
          this.lastAgentJson = json;
          onChange(snapshot);
        }
      } catch (err) {
        console.warn("[server-source] agents poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["agents"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  subscribeTasks(onChange: (tasks: Task[]) => void): () => void {
    const tick = async () => {
      try {
        const tasks = await api.fetchTasks(await this.cfg());
        const json = JSON.stringify(tasks);
        if (json !== this.lastTasksJson) {
          this.lastTasksJson = json;
          onChange(tasks);
        }
      } catch (err) {
        console.warn("[server-source] tasks poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["tasks"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  subscribeCheckpoints(
    onChange: (checkpoints: Checkpoint[]) => void,
  ): () => void {
    const tick = async () => {
      try {
        const checkpoints = await api.fetchCheckpoints(await this.cfg());
        const json = JSON.stringify(checkpoints);
        if (json !== this.lastCheckpointsJson) {
          this.lastCheckpointsJson = json;
          onChange(checkpoints);
        }
      } catch (err) {
        console.warn("[server-source] checkpoints poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["checkpoints"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  subscribeProjectTimeline(
    onChange: (events: ProjectTimelineEvent[]) => void,
  ): () => void {
    const tick = async () => {
      try {
        const events = await api.fetchProjectTimeline(await this.cfg());
        const json = JSON.stringify(events);
        if (json !== this.lastTimelineJson) {
          this.lastTimelineJson = json;
          onChange(events);
        }
      } catch (err) {
        console.warn("[server-source] timeline poll failed:", err);
      }
    };
    const run = ServerSource.guarded(tick);
    run();
    const timer = setInterval(run, this.pollMs);
    const deregister = this.register(["timeline"], run);
    return () => {
      clearInterval(timer);
      deregister();
    };
  }

  async createCheckpoint(input: CheckpointInput): Promise<Checkpoint> {
    return api.createCheckpoint(await this.cfg(), input);
  }

  async restoreCheckpoint(checkpointId: string): Promise<void> {
    await api.restoreCheckpoint(await this.cfg(), checkpointId);
    this.infraBundle = undefined;
  }

  async deleteCheckpoint(checkpointId: string): Promise<void> {
    await api.deleteCheckpoint(await this.cfg(), checkpointId);
  }

  private async fetchAll(): Promise<ElementSnapshot[]> {
    const cfg = await this.cfg();
    const [elements, { timelines }] = await Promise.all([
      api.fetchElements(cfg),
      api.fetchTimelinesConditional(cfg, undefined),
    ]);
    return elements.map((element) => ({
      element,
      timeline: timelines[element.id] ?? [],
    }));
  }

  private async fetchInfra(): Promise<InfraSnapshot> {
    const cfg = await this.cfg();
    const { nodes, edges, flows } = await this.fetchInfraBundle(cfg);
    return { nodes, edges, flows };
  }

  async saveElement(element: SaveableElement): Promise<DesignElement> {
    return api.saveElement(await this.cfg(), element);
  }

  async documentElement(
    elementId: string,
    binding: ApiBinding,
    version: { version: string; changeLog: string; action: "created" | "modified" },
  ): Promise<void> {
    // The server stamps author + timestamp and derives the endpoint snapshot, so
    // only the label/log/action travel; author here is a placeholder it ignores.
    await api.bindApiToElement(await this.cfg(), elementId, binding, {
      version: version.version,
      changeLog: version.changeLog,
      action: version.action,
      author: "canvas",
    });
  }

  async undocumentElement(
    elementId: string,
    version: { version: string; changeLog: string; title?: string },
  ): Promise<void> {
    await api.unbindApiFromElement(await this.cfg(), elementId, {
      version: version.version,
      changeLog: version.changeLog,
      author: "canvas",
      ...(version.title ? { endpoint: { title: version.title } } : {}),
    });
  }

  async deleteElement(elementId: string): Promise<void> {
    await api.deleteElement(await this.cfg(), elementId);
    this.infraBundle = undefined;
  }

  async saveInfraNode(node: InfraNode): Promise<void> {
    await api.saveInfraNode(await this.cfg(), node);
    this.infraBundle = undefined;
  }

  async deleteInfraNode(nodeId: string): Promise<void> {
    await api.deleteInfraNode(await this.cfg(), nodeId);
    this.infraBundle = undefined;
  }

  async saveInfraEdge(edge: InfraEdge): Promise<void> {
    await api.saveInfraEdge(await this.cfg(), edge);
    this.infraBundle = undefined;
  }

  async deleteInfraEdge(edgeId: string): Promise<void> {
    await api.deleteInfraEdge(await this.cfg(), edgeId);
    this.infraBundle = undefined;
  }

  async saveInfraFlow(flow: InfraFlow): Promise<void> {
    await api.saveInfraFlow(await this.cfg(), flow);
    this.infraBundle = undefined;
  }

  async deleteInfraFlow(flowId: string): Promise<void> {
    await api.deleteInfraFlow(await this.cfg(), flowId);
    this.infraBundle = undefined;
  }

  async saveEntity(entity: Entity): Promise<void> {
    await api.saveEntity(await this.cfg(), entity);
    this.infraBundle = undefined;
  }

  async deleteEntity(entityId: string): Promise<void> {
    await api.deleteEntity(await this.cfg(), entityId);
    this.infraBundle = undefined;
  }

  async saveEntityRelation(relation: EntityRelation): Promise<void> {
    await api.saveEntityRelation(await this.cfg(), relation);
    this.infraBundle = undefined;
  }

  async saveAgentNode(agent: AgentNode): Promise<void> {
    await api.saveAgentNode(await this.cfg(), agent);
  }

  async deleteAgentNode(agentId: string): Promise<void> {
    await api.deleteAgentNode(await this.cfg(), agentId);
  }

  async saveMcpServer(server: McpServerNode): Promise<void> {
    await api.saveMcpServer(await this.cfg(), server);
  }

  async deleteMcpServer(serverId: string): Promise<void> {
    await api.deleteMcpServer(await this.cfg(), serverId);
  }

  async deleteEntityRelation(relationId: string): Promise<void> {
    await api.deleteEntityRelation(await this.cfg(), relationId);
    this.infraBundle = undefined;
  }

  async saveTask(task: Task): Promise<void> {
    await api.saveTask(await this.cfg(), task);
  }

  async deleteTask(taskId: string): Promise<void> {
    await api.deleteTask(await this.cfg(), taskId);
  }

  async listMembers(): Promise<api.Roster> {
    return api.listMembers(await this.cfg());
  }

  /** In-flight and finished asset fetches; an asset never changes, so one fetch each. */
  private readonly assetUrls = new Map<string, Promise<string>>();

  /** `<image href>` can't carry the session token, so fetch with it and hand back a blob URL. */
  assetUrl(name: string): Promise<string> {
    let url = this.assetUrls.get(name);
    if (!url) {
      url = this.cfg().then((cfg) => api.fetchAsset(cfg, name)).then(blobUrlFromAsset);
      // Forget a failure so the next render retries (e.g. the file arrives with a pull).
      url.catch(() => this.assetUrls.delete(name));
      this.assetUrls.set(name, url);
    }
    return url;
  }

  async uploadAsset(bytes: Uint8Array): Promise<AssetInfo> {
    return api.uploadAsset(await this.cfg(), bytes);
  }


}

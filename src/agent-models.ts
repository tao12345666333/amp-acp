import { spawnSync } from 'node:child_process';

/**
 * A model Amp offers for a thread, discovered from the installed Amp CLI.
 */
export interface AmpModel {
  /** The model id, passed to the Amp CLI as `--model <provider/model>`. */
  modelId: string;
  /** Human-readable label shown in clients. */
  name: string;
  /**
   * Efforts the model accepts as `--effort`; empty when it has none, unset when unknown.
   * Amp reports an empty list for custom-provider reasoning models whose levels are not
   * enumerated, so an empty list with `reasoning: true` stays unknown here.
   */
  efforts?: string[];
}

export interface DiscoverModelsOptions {
  /** Override for `amp plugins show-agent-options --json` stdout. Return null to skip CLI discovery. */
  showAgentOptions?: (cwd: string) => string | null;
}

const SHOW_AGENT_OPTIONS_TIMEOUT_MS = 8000;

/**
 * How long a successful `amp plugins show-agent-options` result is reused.
 * Matches the plugin-mode discovery cache: short enough that Amp releases
 * show up in new sessions within about a minute, long enough that
 * `session/new` does not block the event loop on a spawn every time.
 */
export const SHOW_AGENT_OPTIONS_CACHE_TTL_MS = 60_000;

const RETRY_AFTER_MS = 30_000;
const MAX_CATALOG_AGE_MS = 5 * 60_000;
const showAgentOptionsCache = new Map<string, { refreshAt: number; discardAt: number; stdout: string }>();

interface ShowAgentOptionsModel {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
  capabilities?: { efforts?: unknown; reasoning?: unknown };
}

interface ShowAgentOptionsPayload {
  models?: unknown;
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parse `amp plugins show-agent-options --json` output.
 *
 * The payload is an object with a `models` array. Each model exposes an `id`
 * such as `anthropic/claude-opus-5-5` and a `displayName`; older payloads may
 * only include `name`. Entries without an id are skipped, duplicate ids keep
 * their first occurrence, and malformed JSON produces an empty list so an
 * unexpected CLI response cannot break session setup.
 */
export function parseShowAgentOptions(output: string): AmpModel[] {
  return parseCatalog(output) ?? [];
}

/** A valid empty list clears the selector. Invalid output can use a previous result. */
function parseCatalog(output: string): AmpModel[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }

  const rawModels = Array.isArray(parsed) ? parsed : (parsed as ShowAgentOptionsPayload | null)?.models;
  if (!Array.isArray(rawModels)) return null;

  const models: AmpModel[] = [];
  const seen = new Set<string>();
  for (const raw of rawModels) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as ShowAgentOptionsModel;
    const modelId = stringField(entry.id);
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    const efforts = entry.capabilities?.efforts;
    const reasoning = entry.capabilities?.reasoning;
    let parsedEfforts: string[] | undefined;
    if (Array.isArray(efforts)) {
      const values = efforts.filter((effort): effort is string => typeof effort === 'string');
      parsedEfforts = values.length === 0 && reasoning === true ? undefined : values;
    } else if (entry.capabilities) {
      parsedEfforts = reasoning === true ? undefined : [];
    }
    models.push({
      modelId,
      name: stringField(entry.displayName) || stringField(entry.name) || modelId,
      ...(parsedEfforts !== undefined ? { efforts: parsedEfforts } : {}),
    });
  }
  return rawModels.length > 0 && models.length === 0 ? null : models;
}

/**
 * Run `amp plugins show-agent-options --json` in `cwd`. A failed refresh
 * delays the next probe without extending the original catalog's lifetime.
 * A cold miss can retry on the very next session.
 * Set `AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS=1` to skip the CLI (used by tests).
 */
export function readShowAgentOptions(cwd: string): string | null {
  if (process.env.AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS === '1') return null;
  const command = process.env.AMP_CLI_PATH ?? 'amp';
  const cacheKey = `${cwd}\0${command}`;
  const cached = showAgentOptionsCache.get(cacheKey);
  if (cached && Date.now() < cached.refreshAt && Date.now() < cached.discardAt) return cached.stdout;
  try {
    const result = spawnSync(command, ['plugins', 'show-agent-options', '--json'], {
      cwd,
      encoding: 'utf8',
      timeout: SHOW_AGENT_OPTIONS_TIMEOUT_MS,
      env: process.env,
      // stdin is the ACP stream in production; never let the child inherit it.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const { stdout } = result;
    if (!result.error && result.status === 0 && typeof stdout === 'string' && parseCatalog(stdout) !== null) {
      const now = Date.now();
      showAgentOptionsCache.set(cacheKey, {
        refreshAt: now + SHOW_AGENT_OPTIONS_CACHE_TTL_MS,
        discardAt: now + MAX_CATALOG_AGE_MS,
        stdout,
      });
      return stdout;
    }
  } catch {
    // A thrown spawn error follows the same fallback as a failed exit.
  }
  const now = Date.now();
  if (cached && now < cached.discardAt) {
    cached.refreshAt = now + RETRY_AFTER_MS;
    return cached.stdout;
  }
  showAgentOptionsCache.delete(cacheKey);
  return null;
}

/** Drop cached `amp plugins show-agent-options --json` output. Used by tests. */
export function clearShowAgentOptionsCache(): void {
  showAgentOptionsCache.clear();
}

/**
 * Discover the models the installed Amp CLI offers for a thread.
 *
 * Amp replaced the built-in `low`/`medium`/`high`/`ultra` dial modes with a
 * model selector; this is its discovery command. Without a usable result
 * sessions can still run with Amp's own default model.
 */
export function discoverModels(cwd: string, options: DiscoverModelsOptions = {}): AmpModel[] {
  const showAgentOptions = options.showAgentOptions ?? readShowAgentOptions;
  return parseShowAgentOptions(showAgentOptions(cwd) ?? '');
}

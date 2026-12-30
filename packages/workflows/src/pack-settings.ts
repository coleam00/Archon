/**
 * Pack settings: declared once by a pack, valued per project, resolved once per run.
 *
 *  - The DECLARATION is `<pack>/.pack/pack.yaml`, a top-level `inputs:` block in the
 *    workflow input-spec shape plus a `type`, and optionally a `section` and `file: true`. (The same file's `bindings:` block holds the
 *    trigger bindings the pack recommends; see `schemas/pack-bindings.ts`. Its `forge:` block
 *    names the forge capabilities the pack calls; see `run-forge-access.ts`. Its `groups:` list
 *    names the folders that hold workflow folders one level down; see `workflow-discovery/pack-layout.ts`.) It lives in a dot folder because neither
 *    workflow loader reads one at a pack root: the flat loader would parse a `.yaml` beside
 *    the workflow folders as a workflow of its own, and the packaged loader skips dot
 *    folders as it does `.shared/`. A source capture copies the pack tree whole, so a
 *    resumed run or a child run reads the declaration its source was captured with.
 *  - The PROJECT VALUES are `.archon/packs/<settings key>.yaml`, a top-level `settings:`
 *    map. A run with a worktree reads them from its capture, which holds the project's base
 *    branch with the launch checkout's uncommitted files on top, so a change never sets the
 *    rules it is judged by; any other run reads its working directory (`runPackSettings`).
 *    The settings key is the pack's published
 *    `<owner>.<name>` when discovery knows it and its discovery key otherwise
 *    (`packSettingsKey`), so a pack run from its own folder reads the installed pack's
 *    file. (`config.<name>.yaml` already names a `--config` run layer, so that spelling is
 *    not reused.)
 *  - A run RESOLVES them once, when it starts, and stores the result on its row: the
 *    declaration default, then the workflow's own input default, then the project file,
 *    then the run's supplied inputs. Both defaults are the author's; the project file is
 *    the project's choice and beats them. A resume reads the row, never the files.
 *    A `file` setting the workflow reads (`WorkflowPackMember.fileSettingReads`) must then
 *    name a file; `archon validate` makes the same check. The file itself is not captured:
 *    its path is looked for, and opened, in the run's checkout ({@link SettingFiles}).
 *
 * Settings belong to a run, not to a node: a run reads its root workflow's pack, and a
 * `workflow:` child, being a run of its own, reads its own. An `include:`d block from the
 * includer's own pack reads the settings the run resolved, as it does run directly; one
 * from another pack takes nothing from its pack, and its includer passes what it needs
 * through `with:` (`include/inline.ts`).
 */
import { readdir, readFile, stat } from 'fs/promises';
import type { z } from 'zod';
import { isAbsolute, join, sep } from 'path';
import { inputEnvKeyCollision } from './loader/workflow-fields';
import { numbersAsWritten, parseYaml } from './loader/yaml';
import { parsePackBindings } from './pack-bindings';
import { isValidWorkflowFolderSegment, PACK_DECLARATION_PATH } from './packaged-workflow';
import { FIXTURES_DIR } from './fixture-layout';
import type { JsonValue } from './output-ref';
import { INPUT_NAME_PATTERN } from './schemas/node-bindings';
import type { ResolvedWorkflow } from './schemas';
import type { PackBinding } from './schemas/pack-bindings';
import {
  PACK_SETTING_KEYS,
  packForgeNeedsSchema,
  packSettingSpecSchema,
  type PackForgeNeeds,
  type FileSettingRefusal,
  type PackSettingOrigin,
  type PackSettingSpec,
  type WorkflowPack,
  type WorkflowPackMember,
} from './schemas/pack-settings';
import { defaultRunInputs, requiresCallerValue } from './workflow-inputs';
import { workflowNoticeDataSchema } from './workflow-notice';
import { PACK_SETTINGS_DIR, packSettingsKey, splitInstalledPackKey } from './pack-key';
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.pack-settings');
  return cachedLog;
}

/** Where a project's pack settings files are read. */
export interface PackSettingsSource {
  /** The project root holding `.archon/packs`: a checkout, or a composed or captured copy. */
  readonly root: string;
  /**
   * For a copy: the side a project-relative settings file is from, such as `on origin/dev at
   * 48cd54305a12`. A message then names the file and its side, never the copy's own path.
   */
  readonly origin?: (file: string) => string;
}

/** Where the path of a `file: true` setting is looked for. */
export interface SettingFiles {
  /** The checkout a relative path is joined to: the run's, or the one its start is checked in. */
  readonly root: string;
  /** Whether a relative path missing under `root` is in the checkout the run will get. */
  readonly alsoHas?: (path: string) => Promise<boolean>;
}

/** Every pack-settings failure a caller reports: it names the file and the key. */
export class PackSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackSettingsError';
  }
}

/**
 * A fresh run refused because a `file` setting its workflow reads names no file. The
 * fields describe the first such setting; the message names every one.
 */
export class FileSettingError extends PackSettingsError {
  /** The first such setting, as a refused start records it. */
  readonly fileSetting: FileSettingRefusal;

  constructor(
    source: PackSettingsSource,
    pack: SettingsKeyed,
    first: FileSettingFinding,
    rest: readonly FileSettingFinding[]
  ) {
    super([first, ...rest].map(finding => fileSettingMessage(source, pack, finding)).join('; '));
    this.name = 'FileSettingError';
    const { setting, path, origin } = first;
    const file = source.origin && settingsFileLabel(source, packSettingsFile(pack));
    this.fileSetting = { setting, path, origin, ...(file ? { settingsFile: file } : {}) };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A setting's value as its text, or the reason it is not one. YAML booleans are accepted
 * for a `bool` only; any other non-string is refused rather than stringified. A number has
 * already lost what was written (`1.10` reads as 1.1): a settings file and a pack's `default:`
 * hand over its text instead (`numbersAsWritten`), and any other source, such as the JSON of a
 * trigger file, has none left to read.
 */
export function packSettingValue(
  spec: PackSettingSpec,
  raw: unknown
): { value: string } | { error: string } {
  if (typeof raw === 'boolean' && spec.type === 'bool') return { value: String(raw) };
  if (typeof raw !== 'string') {
    return {
      error: `must be a string (quote it in YAML), got ${Bun.inspect(raw, { depth: 0, colors: false })}`,
    };
  }
  switch (spec.type) {
    case 'string':
      return { value: raw };
    case 'bool':
      return raw === 'true' || raw === 'false'
        ? { value: raw }
        : { error: `must be true or false, got '${raw}'` };
    case 'enum':
      return spec.values.includes(raw)
        ? { value: raw }
        : { error: `must be one of ${spec.values.join(', ')}, got '${raw}'` };
    case 'list':
      return raw === '' || raw.split(',').every(item => item.trim() !== '')
        ? { value: raw }
        : { error: `must be a comma-separated list with no empty items, got '${raw}'` };
  }
}

/** Throws a {@link PackSettingsError} prefixed with the file it is about. */
export type Fail = (detail: string) => never;

function failIn(label: string): Fail {
  return detail => {
    throw new PackSettingsError(`${label}: ${detail}`);
  };
}

/**
 * The mapping under each of a file's allowed top-level keys; a key that is absent or empty
 * is left out. Any other top-level key fails: an unknown key is a typo, not a no-op.
 * A key in `scalars` is allowed too and returned as written, for its caller to check.
 */
function topLevelMappings<K extends string, S extends string = never>(
  text: string,
  keys: readonly K[],
  fail: Fail,
  scalars: readonly S[] = []
): Partial<Record<K, Record<string, unknown>>> & Partial<Record<S, unknown>> {
  const allowed = [...keys, ...scalars].map(key => `'${key}:'`).join(', ');
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return fail(`not valid YAML: ${(error as Error).message}`);
  }
  if (raw === null || raw === undefined) return {};
  if (!isPlainObject(raw)) return fail(`must be a mapping with ${allowed}`);
  const unknown = Object.keys(raw).find(k => ![...keys, ...scalars].some(key => key === k));
  if (unknown !== undefined)
    return fail(`unknown key '${unknown}'; this file holds only ${allowed}`);
  const mappings: Partial<Record<K, Record<string, unknown>>> = {};
  for (const key of keys) {
    const inner = raw[key];
    if (inner === undefined || inner === null) continue;
    if (!isPlainObject(inner)) return fail(`'${key}' must be a mapping`);
    mappings[key] = inner;
  }
  const values: Partial<Record<S, unknown>> = {};
  for (const key of scalars) {
    if (raw[key] !== undefined && raw[key] !== null) values[key] = raw[key];
  }
  return { ...mappings, ...values };
}

/** One validated setting declaration; its default already checked against its type. */
function parseSettingSpec(
  name: string,
  rawSpec: unknown,
  asWritten: ReturnType<typeof numbersAsWritten>,
  fail: Fail
): PackSettingSpec {
  if (!INPUT_NAME_PATTERN.test(name)) {
    fail(
      `input '${name}' is not a valid name: start with a letter or underscore, then letters, digits, underscores or hyphens`
    );
  }
  // Assigning `__proto__` to a plain object sets its prototype, so the value would vanish.
  if (name === '__proto__') fail(`'__proto__' cannot be a setting name`);
  const authored =
    isPlainObject(rawSpec) && Object.hasOwn(rawSpec, 'default')
      ? { ...rawSpec, default: asWritten(rawSpec.default, 'inputs', name, 'default') }
      : (rawSpec ?? {});
  const parsed = packSettingSpecSchema.safeParse(authored);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at '${issue.path.join('.')}'` : '';
    return fail(`input '${name}' is invalid${where}: ${issue?.message ?? 'unknown error'}`);
  }
  const rawDefault = parsed.data.default;
  const spec = authoredSpec(name, parsed.data, fail);
  if (rawDefault === undefined) return spec;
  if (spec.required === true) {
    fail(`input '${name}' sets both 'required' and 'default'; a default makes it optional`);
  }
  const checked = packSettingValue(spec, rawDefault);
  if ('error' in checked) return fail(`input '${name}' default ${checked.error}`);
  return { ...spec, default: checked.value };
}

/**
 * The parsed spec without its unchecked default, with `file` kept only as `true`
 * (`file: false` says nothing) and only on a string setting.
 */
function authoredSpec(
  name: string,
  parsed: z.infer<typeof packSettingSpecSchema>,
  fail: Fail
): PackSettingSpec {
  if (parsed.file === true && parsed.type !== 'string') {
    fail(
      `input '${name}' sets 'file' but is type '${parsed.type}'; only a string setting names a file`
    );
  }
  if (parsed.type === 'enum') {
    const { default: _default, file: _file, ...spec } = parsed;
    return spec;
  }
  const { default: _default, file, values: _values, ...spec } = parsed;
  return file === true ? { ...spec, file: true } : spec;
}

/** The keys of an authored setting this Archon does not know; the schema strips them. */
function ignoredSettingKeys(rawSpec: unknown): string[] {
  return isPlainObject(rawSpec)
    ? Object.keys(rawSpec).filter(key => !PACK_SETTING_KEYS.has(key))
    : [];
}

/** What a pack's `.pack/pack.yaml` declares; a key is absent when the pack declares none. */
export interface PackDeclaration {
  readonly settings?: Record<string, PackSettingSpec>;
  readonly bindings?: Record<string, PackBinding>;
  readonly forge?: PackForgeNeeds;
  readonly deprecated?: string;
  /**
   * The pack's group folders: each holds workflow folders one level down
   * (`flows/<workflow>/`). The pack layout (`pack-layout.ts`) reads them; like `warnings`,
   * they stay off `WorkflowPack`, which runs carry.
   */
  readonly groups?: readonly string[];
  /**
   * Keys of a setting this Archon ignored, one message each. Discovery adds them to each
   * pack workflow's parse warnings; they stay off `WorkflowPack`, which runs carry.
   */
  readonly warnings?: readonly string[];
}

/**
 * Parse a pack declaration: a top-level `inputs:` map of settings, a top-level
 * `bindings:` map of the trigger bindings the pack recommends, and a top-level `forge:`
 * block of the forge capabilities its workflows call, a top-level `deprecated:` message
 * that every top-level run of the pack gives as a notice, and a top-level `groups:` list of
 * the folders that hold workflow folders one level down. Each setting name follows
 * the input-name grammar, each spec the setting schema, and each default its own type.
 * Two names folding to one `INPUTS_*` key are refused here, where all are visible.
 *
 * @param label how errors name the file.
 * @throws PackSettingsError naming the file and the key.
 */
export function parsePackDeclaration(text: string, label: string): PackDeclaration {
  const fail = failIn(label);
  const declared = topLevelMappings(text, ['inputs', 'bindings', 'forge'], fail, [
    'deprecated',
    'groups',
  ]);
  const asWritten = numbersAsWritten(text);
  const settings: Record<string, PackSettingSpec> = {};
  const warnings: string[] = [];
  for (const [name, rawSpec] of Object.entries(declared.inputs ?? {})) {
    settings[name] = parseSettingSpec(name, rawSpec, asWritten, fail);
    for (const key of ignoredSettingKeys(rawSpec)) {
      warnings.push(`${label}: input '${name}': unknown key '${key}' is ignored`);
    }
  }
  const collision = inputEnvKeyCollision(Object.keys(settings));
  if (collision !== null) fail(collision);
  const bindings = parsePackBindings(declared.bindings ?? {}, fail);
  const forge = declared.forge === undefined ? undefined : parseForgeNeeds(declared.forge, fail);
  const deprecated =
    declared.deprecated === undefined ? undefined : parseDeprecated(declared.deprecated, fail);
  const groups = declared.groups === undefined ? undefined : parseGroups(declared.groups, fail);
  return {
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(Object.keys(bindings).length > 0 ? { bindings } : {}),
    ...(forge ? { forge } : {}),
    ...(deprecated !== undefined ? { deprecated } : {}),
    ...(groups !== undefined ? { groups } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * A group is a folder at the pack root, named as a workflow folder is. `fixtures` holds
 * dry-run stub data and is never read for workflows, so it cannot be a group.
 */
function parseGroups(raw: unknown, fail: Fail): readonly string[] {
  if (!Array.isArray(raw)) return fail(`'groups' must be a list of folder names`);
  const groups: string[] = [];
  for (const group of raw) {
    if (typeof group !== 'string' || !isValidWorkflowFolderSegment(group) || group === FIXTURES_DIR)
      return fail(`'groups' entry ${JSON.stringify(group)} is not a folder at the pack root`);
    if (groups.includes(group)) return fail(`'groups' lists '${group}' twice`);
    groups.push(group);
  }
  return groups;
}

/** A run gives the pack's deprecation message as a notice, so it is held to a notice's text. */
function parseDeprecated(raw: unknown, fail: Fail): string {
  const parsed = workflowNoticeDataSchema.shape.text.safeParse(raw);
  if (parsed.success) return parsed.data;
  return fail(`'deprecated' is invalid: ${parsed.error.issues[0]?.message ?? 'unknown error'}`);
}

function parseForgeNeeds(raw: Record<string, unknown>, fail: Fail): PackForgeNeeds {
  const parsed = packForgeNeedsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? ` at '${issue.path.join('.')}'` : '';
  return fail(`'forge' is invalid${where}: ${issue?.message ?? 'unknown error'}`);
}

/** Where a pack's declaration sits, relative to the pack directory. */
export { PACK_DECLARATION_PATH };

/**
 * Read a pack directory's declaration. A pack with no `.pack/pack.yaml` declares nothing.
 *
 * @param label how errors name the pack, e.g. its folder or `owner/name`.
 * @throws PackSettingsError on an unreadable or invalid declaration.
 */
export async function loadPackDeclaration(
  packPath: string,
  label: string
): Promise<PackDeclaration> {
  const fileLabel = `${label}/${PACK_DECLARATION_PATH}`;
  const text = await readOptionalFile(join(packPath, PACK_DECLARATION_PATH), failIn(fileLabel));
  return text === undefined ? {} : parsePackDeclaration(text, fileLabel);
}

/** A file's text, or undefined when it does not exist. */
async function readOptionalFile(path: string, fail: Fail): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return fail(`could not be read: ${(error as Error).message}`);
  }
}

/** What names a pack's project settings file. */
type SettingsKeyed = Pick<WorkflowPack, 'key' | 'published'>;

/** Where a project sets a pack's values, relative to the project root. */
export function packSettingsFile(pack: SettingsKeyed): string {
  return `${PACK_SETTINGS_DIR}/${packSettingsKey(pack)}.yaml`;
}

/** How a failure names a settings file: its path in a checkout, or its side for a copy. */
function settingsFileLabel(source: PackSettingsSource, file: string): string {
  return source.origin ? `${file} (${source.origin(file)})` : join(source.root, file);
}

/** A pack's settings file is absent, and files for a pack of the same name are not read. */
export interface MisnamedPackSettings {
  /** The project-relative file the pack's settings are read from, which does not exist. */
  readonly read: string;
  /** The project-relative files under another key for the same pack name, sorted. */
  readonly found: readonly string[];
  /** One line naming the file that is read and the files that are not. */
  readonly message: string;
}

/**
 * The settings files a run of `pack` would silently not read: when the pack declares
 * settings and its own file is missing, the other `.archon/packs/` files named for a pack
 * of the same name, `<name>.yaml` or `<owner>.<name>.yaml` for any owner. Undefined when
 * there is nothing to report.
 *
 * This is a diagnostic beside the lookup, never a gate: a project may allow its settings
 * file to be opened by name but not `.archon/packs/` to be listed, and a run there starts as
 * it did before this check existed. Such a scan is skipped with a warning naming the folder.
 */
export async function misnamedPackSettingsFiles(
  source: PackSettingsSource,
  pack: Pick<WorkflowPack, 'key' | 'published' | 'settings'>
): Promise<MisnamedPackSettings | undefined> {
  if (Object.keys(pack.settings ?? {}).length === 0) return undefined;
  const read = packSettingsFile(pack);
  if ((await fileProblem(join(source.root, read))) !== 'does not exist') return undefined;
  const folder = join(source.root, PACK_SETTINGS_DIR);
  let entries: string[];
  try {
    entries = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      getLog().warn({ err: error, folder }, 'pack_settings_misnamed_scan_failed');
    return undefined;
  }
  const name = pack.published?.name ?? pack.key;
  const found = entries
    .filter(entry => entry.endsWith('.yaml'))
    .map(entry => entry.slice(0, -'.yaml'.length))
    .filter(stem => stem === name || splitInstalledPackKey(stem)?.name === name)
    .map(stem => `${PACK_SETTINGS_DIR}/${stem}.yaml`)
    .filter(file => file !== read)
    .sort();
  if (found.length === 0) return undefined;
  const label = (file: string): string => (source.origin ? settingsFileLabel(source, file) : file);
  const verb = found.length === 1 ? 'is' : 'are';
  return {
    read,
    found,
    message: `${label(read)} does not exist, so pack '${pack.key}' takes no project settings; ${found.map(label).join(', ')} ${verb} not read. Rename the file, or set "owner" in the pack's archon-plugin.json to match.`,
  };
}

/**
 * The values this project sets for a pack in its settings file (`packSettingsFile`).
 * A missing file sets nothing; an unknown key, a value of the wrong type, or any top-level key other than
 * `settings:` fails.
 *
 * @throws PackSettingsError naming the file and the key.
 */
export async function readProjectPackSettings(
  source: PackSettingsSource,
  pack: WorkflowPack
): Promise<Record<string, string>> {
  return readProjectValues(source, pack, pack.settings ?? {});
}

/**
 * Every reason a start of `workflow` would be refused for its pack's settings, one message
 * each: the project's values, each `required` setting without a value, and each `file`
 * setting the workflow reads whose value names no file. These are the checks a fresh run
 * makes at start ({@link resolveRunStartInputs}), on the same settings with the same
 * resolution, so what validate accepts starts and what it reports is refused.
 *
 * @param supplied the inputs the start is known to pass. Their values are known only then, so
 *   only the project's own values are checked for them. An input the workflow itself requires
 *   counts as passed: no start gets this far without it.
 */
export async function validateProjectPackSettings(
  source: PackSettingsSource,
  files: SettingFiles,
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  supplied: readonly string[] = []
): Promise<string[]> {
  const pack = workflow.pack;
  if (pack === undefined) return [];
  const errors: string[] = [];
  const path = settingsFileLabel(source, packSettingsFile(pack));
  // Settings whose value is already reported, or known only at the start.
  const settled = new Set(supplied);
  for (const [name, spec] of Object.entries(workflow.inputs ?? {}))
    if (requiresCallerValue(spec)) settled.add(name);
  let values: Record<string, string>;
  try {
    values = await readProjectValues(source, pack, pack.settings ?? {}, (detail, name) => {
      errors.push(`${path}: ${detail}`);
      settled.add(name);
    });
  } catch (error) {
    if (!(error instanceof PackSettingsError)) throw error;
    errors.push(error.message);
    return errors;
  }
  const layers = startValueLayers(workflow, values, undefined);
  const missing = missingRequiredSettings(pack, layers).filter(name => !settled.has(name));
  if (missing.length > 0) errors.push(requiredSettingsMessage(source, pack, missing));
  for (const finding of await fileSettingFindings(files, pack, layers)) {
    if (!settled.has(finding.setting)) errors.push(fileSettingMessage(source, pack, finding));
  }
  return errors;
}

/** A `file` setting a workflow reads whose resolved value names no file. */
interface FileSettingFinding {
  readonly setting: string;
  readonly value: string;
  /** The path that was checked: the value joined to the project root unless absolute. */
  readonly path: string;
  readonly origin: PackSettingOrigin;
  readonly problem: string;
}

/** How a message names where a setting's value came from. */
export const PACK_SETTING_ORIGIN_TEXT: Record<PackSettingOrigin, string> = {
  supplied: "the run's inputs",
  project: "the project's pack settings file",
  workflow_default: "the workflow's input default",
  pack_default: "the pack's default",
};

/** Names the setting, the value, the checked path and where the value came from. */
function fileSettingMessage(
  source: PackSettingsSource,
  pack: SettingsKeyed,
  finding: FileSettingFinding
): string {
  return `${settingsFileLabel(source, packSettingsFile(pack))}: setting '${finding.setting}' names file '${finding.value}', which ${finding.problem} (${finding.path}); the value comes from ${PACK_SETTING_ORIGIN_TEXT[finding.origin]}`;
}

/** Where a fresh run's values come from, highest first: the order start resolves a setting in. */
type StartValueLayers = readonly (readonly [
  PackSettingOrigin,
  Readonly<Record<string, JsonValue>>,
])[];

function startValueLayers(
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  projectValues: Readonly<Record<string, string>>,
  supplied: Readonly<Record<string, JsonValue>> | undefined
): StartValueLayers {
  return [
    ['supplied', supplied ?? {}],
    ['project', projectValues],
    ['workflow_default', defaultRunInputs(workflow.inputs) ?? {}],
    ['pack_default', packSettingDefaults(workflow.pack)],
  ];
}

/** The `file` settings a fresh run checks: those the workflow reads, or all when discovery did not record which. */
function checkedFileSettings(pack: WorkflowPackMember): string[] {
  const read = pack.fileSettingReads === undefined ? undefined : new Set(pack.fileSettingReads);
  return Object.entries(pack.settings ?? {})
    .filter(([name, spec]) => spec.file === true && (read === undefined || read.has(name)))
    .map(([name]) => name);
}

/** The checked `file` settings whose value, resolved as a fresh run resolves it, names no file. */
async function fileSettingFindings(
  files: SettingFiles,
  pack: WorkflowPackMember,
  layers: StartValueLayers
): Promise<FileSettingFinding[]> {
  const findings: FileSettingFinding[] = [];
  for (const setting of checkedFileSettings(pack)) {
    // An own-key lookup: a setting may be named `constructor`, which a plain object inherits.
    const layer = layers.find(([, values]) => Object.hasOwn(values, setting));
    if (layer === undefined) continue;
    const [origin, values] = layer;
    const raw = values[setting] ?? null;
    const value = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const checked =
      typeof raw === 'string'
        ? await fileSettingProblem(files, value)
        : { path: value, problem: 'is not a path' };
    if (checked !== undefined) findings.push({ setting, value, origin, ...checked });
  }
  return findings;
}

/**
 * The start check for `file` settings alone, for a host that refuses a start before it
 * launches. Any other pack-settings failure, such as a bad project file, is left to the
 * run's own start ({@link resolveRunStartInputs}), which fails the run with its message.
 *
 * @throws FileSettingError when a `file` setting the workflow reads names no file.
 */
export async function assertReadFileSettings(
  source: PackSettingsSource,
  files: SettingFiles,
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  supplied: Readonly<Record<string, JsonValue>> | undefined
): Promise<void> {
  const pack = workflow.pack;
  if (pack === undefined || checkedFileSettings(pack).length === 0) return;
  let projectValues: Record<string, string>;
  try {
    projectValues = await readProjectPackSettings(source, pack);
  } catch (error) {
    if (error instanceof PackSettingsError) return;
    throw error;
  }
  const layers = startValueLayers(workflow, projectValues, supplied);
  const [first, ...rest] = await fileSettingFindings(files, pack, layers);
  if (first !== undefined) throw new FileSettingError(source, pack, first, rest);
}

/** Why a file setting's value does not name a file; undefined when it does or is empty. */
async function fileSettingProblem(
  files: SettingFiles,
  value: string
): Promise<{ path: string; problem: string } | undefined> {
  if (value === '') return undefined;
  // Joined, not resolved: normalizing would drop a trailing slash or fold `..` across a
  // symlink, so validate would check a different path than a stage opens.
  const path = isAbsolute(value) ? value : `${files.root}${sep}${value}`;
  // A trailing separator writes a directory. Decide that from the value, not `stat`: Windows
  // drops the final separator, so a file written as `file.md/` would read as a file there.
  if (value.endsWith('/') || value.endsWith('\\')) return { path, problem: 'is not a file' };
  const problem = await fileProblem(path);
  if (problem === undefined) return undefined;
  const elsewhere =
    problem === 'does not exist' && !isAbsolute(value) && (await files.alsoHas?.(value)) === true;
  return elsewhere ? undefined : { path, problem };
}

/** Why a file setting's resolved path is not a file, or undefined when it is one. */
async function fileProblem(path: string): Promise<string | undefined> {
  try {
    return (await stat(path)).isFile() ? undefined : 'is not a file';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'does not exist';
    return `could not be read: ${(error as Error).message}`;
  }
}

function packSettingDefaults(pack: WorkflowPack | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, spec] of Object.entries(pack?.settings ?? {})) {
    if (spec.default !== undefined) values[name] = spec.default;
  }
  return values;
}

async function readProjectValues(
  source: PackSettingsSource,
  pack: SettingsKeyed,
  declared: Readonly<Record<string, PackSettingSpec>>,
  reportSettingError?: (detail: string, name: string) => void
): Promise<Record<string, string>> {
  const file = packSettingsFile(pack);
  const fail = failIn(settingsFileLabel(source, file));
  const report: (detail: string, name: string) => void = reportSettingError ?? fail;
  const text = await readOptionalFile(join(source.root, file), fail);
  const settings =
    text === undefined ? undefined : topLevelMappings(text, ['settings'], fail).settings;
  const asWritten = numbersAsWritten(text ?? '');
  const known = Object.keys(declared).sort();
  const declaredList = known.length > 0 ? known.map(n => `'${n}'`).join(', ') : 'no settings';
  const values: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(settings ?? {})) {
    const spec = Object.hasOwn(declared, name) ? declared[name] : undefined;
    if (spec === undefined) {
      report(`unknown setting '${name}'; pack '${pack.key}' declares ${declaredList}`, name);
      continue;
    }
    const checked = packSettingValue(spec, asWritten(rawValue, 'settings', name));
    if ('error' in checked) {
      report(`setting '${name}' ${checked.error}`, name);
      continue;
    }
    values[name] = checked.value;
  }
  return values;
}

/** What a fresh run starts with. */
export interface RunStartInputs {
  /** The run's `$INPUTS`; undefined when it has none. */
  inputs: Record<string, JsonValue> | undefined;
  /**
   * The pack's settings file is missing while one under another key for the same pack
   * exists ({@link misnamedPackSettingsFiles}): the run starts without project values, and
   * its start says which file it did not read.
   */
  settingsMismatch?: MisnamedPackSettings;
}

/**
 * Resolve a fresh run's inputs: its pack's defaults, then the workflow's declared
 * defaults, then the project's values, then what the run was supplied with.
 *
 * @param source where the project's settings file is read.
 * @param files where a `file` setting's path is looked for: the run's own checkout.
 * @param supplied the values the run was invoked with (`--input`, a parent's `with:`).
 * @throws PackSettingsError on a bad project file or a `required` setting left unset.
 * @throws FileSettingError when a `file` setting the workflow reads names no file.
 */
export async function resolveRunStartInputs(
  source: PackSettingsSource,
  files: SettingFiles,
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  supplied: Readonly<Record<string, JsonValue>> | undefined
): Promise<RunStartInputs> {
  const { layers, ...start } = await resolveStartValues(source, workflow, supplied);
  const pack = workflow.pack;
  if (pack !== undefined) {
    const [first, ...rest] = await fileSettingFindings(files, pack, layers);
    if (first !== undefined) throw new FileSettingError(source, pack, first, rest);
  }
  return start;
}

/**
 * {@link resolveRunStartInputs} without the file check, for a check before the start that
 * needs only the values, such as the repository a run names: a file is checked where the
 * run opens it, which for a start on another run's checkout is not the launch checkout.
 */
export async function resolveRunStartValues(
  source: PackSettingsSource,
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  supplied: Readonly<Record<string, JsonValue>> | undefined
): Promise<RunStartInputs> {
  const { layers: _layers, ...start } = await resolveStartValues(source, workflow, supplied);
  return start;
}

async function resolveStartValues(
  source: PackSettingsSource,
  workflow: Pick<ResolvedWorkflow, 'pack' | 'inputs'>,
  supplied: Readonly<Record<string, JsonValue>> | undefined
): Promise<RunStartInputs & { layers: StartValueLayers }> {
  const pack = workflow.pack;
  const projectValues = pack === undefined ? {} : await readProjectPackSettings(source, pack);
  const settingsMismatch = pack && (await misnamedPackSettingsFiles(source, pack));
  const layers = startValueLayers(workflow, projectValues, supplied);
  const merged = layers.reduceRight<Record<string, JsonValue>>(
    (values, [, layer]) => ({ ...values, ...layer }),
    {}
  );
  const missing = pack === undefined ? [] : missingRequiredSettings(pack, layers);
  if (pack !== undefined && missing.length > 0) {
    // The project's values may sit in a file under another key: then the fix is a rename.
    const mismatch = settingsMismatch ? ` ${settingsMismatch.message}` : '';
    throw new PackSettingsError(`${requiredSettingsMessage(source, pack, missing)}${mismatch}`);
  }
  return {
    inputs: Object.keys(merged).length > 0 ? merged : undefined,
    ...(settingsMismatch ? { settingsMismatch } : {}),
    layers,
  };
}

/**
 * The `required` settings no layer sets. Such a setting has no default of its own: the project
 * file, a same-named workflow input default, or a value supplied to the run must set it.
 */
function missingRequiredSettings(pack: WorkflowPack, layers: StartValueLayers): string[] {
  return Object.entries(pack.settings ?? {})
    .filter(
      ([name, spec]) =>
        spec.required === true && !layers.some(([, values]) => Object.hasOwn(values, name))
    )
    .map(([name]) => name);
}

function requiredSettingsMessage(
  source: PackSettingsSource,
  pack: WorkflowPack,
  missing: readonly string[]
): string {
  const plural = missing.length === 1 ? '' : 's';
  const names = missing.map(name => `'${name}'`).join(', ');
  return `${settingsFileLabel(source, packSettingsFile(pack))}: pack '${pack.key}' requires setting${plural} ${names}; set ${missing.length === 1 ? 'it' : 'them'} under 'settings:' or pass --input.`;
}

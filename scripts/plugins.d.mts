export interface PluginDefinition {
  readonly name: string;
  readonly version: string;
  /** Directory a marketplace install copies, such as `plugins/gpt-image`. */
  readonly root: string;
  readonly sourceRoot: string;
  readonly testRoot: string;
  /** Every file of the installed plugin, relative to `root`, sorted. */
  readonly distributionFiles: readonly string[];
  readonly bundle: {
    /** Source of the virtual entry module, resolved from the project root. */
    readonly entryContents: string;
    readonly sourcefile: string;
    readonly define: Readonly<Record<string, string>>;
    readonly loader: Readonly<Record<string, string>>;
    /** Modules whose complete base64 text must appear in the bundle. */
    readonly embeddedBase64Assets: readonly string[];
  };
}

export const PLUGINS: readonly PluginDefinition[];

/** Project-relative path of the plugin's bundled server. */
export function bundleOutfile(plugin: PluginDefinition): string;

/** Build options shared by every bundle build, without `outfile` and `write`. */
export function esbuildOptions(
  plugin: PluginDefinition,
  projectRoot: string,
): Record<string, unknown>;

/** Empties the lines that contain only tabs and spaces. */
export function normalizeBundleText(text: string): string;

export interface PluginApi {
  commands: {
    "search.query": { input: Record<string, unknown>; output: unknown };
  };
}

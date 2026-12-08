// Names that both halves of the bundle have to agree on.
//
// The Host mounts the broker as one MCP server, and the parent agent only ever
// sees the tool names that mount produces: mcp__<SERVER_NAME>__worker_*. The
// broker also names itself in the task pack ("you are the executor <name>"), and
// that sentence must keep matching the server the tools actually arrive through
// — hence one constant instead of two literals in two processes.

/** The MCP server name the plugin mounts the broker under. */
export const SERVER_NAME = "agworker";

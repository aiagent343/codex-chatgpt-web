import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "zhiluopan-elicitation-probe", version: "1.0.0" });

server.registerTool("request_release_note", {
  description: "Request one bounded, non-sensitive release note from the user.",
  inputSchema: {},
}, async () => {
  const result = await server.server.elicitInput({
    mode: "form",
    message: "Provide the isolated release note.",
    requestedSchema: {
      type: "object",
      properties: {
        releaseNote: {
          type: "string",
          title: "Release note",
          description: "One non-sensitive line for the isolated probe.",
          minLength: 1,
          maxLength: 80,
        },
        confirmed: {
          type: "boolean",
          title: "Confirm",
          default: false,
        },
      },
      required: ["releaseNote", "confirmed"],
    },
  });
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
});

await server.connect(new StdioServerTransport());

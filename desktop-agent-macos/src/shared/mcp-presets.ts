import type { McpServerConfig } from './mcp';

type McpServerPreset = Omit<McpServerConfig, 'createdAt' | 'updatedAt'>;

/** OpenIDEA 是内置 MCP 插件：启动时自动登记，界面只提供启停开关。 */
export const OPENIDEA_MCP_ID = 'openidea';

export const OPENIDEA_MCP_PRESET = {
  id: OPENIDEA_MCP_ID,
  name: 'OpenIDEA',
  transport: 'stdio',
  command: '/Applications/OpenIDEA.app/Contents/MacOS/openidea',
  args: ['--mcp-stdio'],
  enabled: false
} satisfies McpServerPreset;

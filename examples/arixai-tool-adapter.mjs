/**
 * Example ArixAI adapter. This file does not call an AI provider: ArixAI keeps
 * control of model selection and tool-choice orchestration, while Arix Tool
 * supplies the software capabilities.
 */
const ARIX_TOOL_BASE_URL = process.env.ARIX_TOOL_BASE_URL;
const ARIX_TOOL_API_KEY = process.env.ARIX_TOOL_API_KEY;

if (!ARIX_TOOL_BASE_URL || !ARIX_TOOL_API_KEY) {
  throw new Error('Set ARIX_TOOL_BASE_URL and ARIX_TOOL_API_KEY in the ArixAI server environment.');
}

async function request(path, options = {}) {
  const response = await fetch(new URL(path, ARIX_TOOL_BASE_URL), {
    ...options,
    headers: {
      Authorization: `Bearer ${ARIX_TOOL_API_KEY}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `Arix Tool returned HTTP ${response.status}`);
  return data;
}

/** Fetch once when building the agent's tool definitions. */
export async function discoverArixTools() {
  const { tools } = await request('/api/v1/tools', { headers: {} , method: 'GET' });
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: `${tool.description}${tool.requiresRunner ? ' This call is asynchronous and returns a jobId.' : ''}`,
      parameters: tool.inputSchema
    }
  }));
}

/** Call when the model returns a function/tool call. */
export async function callArixTool(name, argumentsObject) {
  return request(`/api/v1/tools/${encodeURIComponent(name)}`, {
    method: 'POST',
    body: JSON.stringify(argumentsObject)
  });
}

/** Poll worker-backed jobs. */
export async function getArixJob(jobId) {
  return request(`/api/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'GET' });
}

// Minimal use example:
// const tools = await discoverArixTools();
// Pass `tools` to your own model gateway as the available function tools.
// const result = await callArixTool('javascript_runtime', {
//   action: 'run', code: 'console.log(42)', projectId: 'my-app'
// });
// if (result.jobId) console.log(await getArixJob(result.jobId));

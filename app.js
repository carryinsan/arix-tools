const $ = (id) => document.getElementById(id);
const state = { apiKey: sessionStorage.getItem('arix_tool_key') || '', tools: [], lastResponse: null };

const examples = {
  file_system_manager: { action: 'write', projectId: 'demo', path: 'hello.txt', content: 'Hello from Arix Tool' },
  terminal_executor: { action: 'run', projectId: 'demo', command: 'pwd && ls -la' },
  process_manager: { action: 'start', projectId: 'demo', command: 'node -e "setInterval(() => {}, 1000)"' },
  sandbox_runtime: { action: 'run', language: 'javascript', projectId: 'demo', code: 'console.log("Sandbox is running");' },
  container_runtime: { action: 'capabilities' },
  python_runtime: { action: 'run', projectId: 'demo', code: 'print("Hello from Python")' },
  javascript_runtime: { action: 'run', projectId: 'demo', code: 'console.log("Hello from Node.js")' },
  browser_runtime: { action: 'navigate', url: 'http://127.0.0.1:3000', command: "node -e \"require('http').createServer((req,res)=>res.end('<h1>Arix Tool browser smoke test</h1>')).listen(3000,'127.0.0.1')\"", screenshot: true },
  compiler_engine: { action: 'check', language: 'javascript', code: 'const answer = 42;\nconsole.log(answer);' },
  transpiler: { action: 'transpile', path: 'main.ts', code: 'const answer: number = 42;\nconsole.log(answer);' },
  package_manager: { action: 'list', manager: 'npm' },
  dependency_resolver: { action: 'check', manager: 'npm' },
  code_formatter: { action: 'format', language: 'javascript', path: 'main.js', code: 'const answer=42;console.log(answer)' },
  code_linter: { action: 'lint', language: 'javascript', path: 'main.js', code: 'const answer = 42; console.log(answer);' },
  type_checker: { action: 'check', language: 'typescript', path: 'main.ts', code: 'const answer: number = 42;' },
  static_code_analyzer: { action: 'analyze', language: 'javascript', path: 'main.js', code: 'const answer = 42;' },
  unit_test_runner: { action: 'run', language: 'javascript' },
  integration_test_runner: { action: 'run', language: 'javascript', script: 'test:integration' },
  end_to_end_test_runner: { action: 'run', args: [] },
  debugger: { action: 'debug', language: 'javascript', path: 'main.js', code: 'console.log("debug run");' },
  git_engine: { action: 'status' },
  code_diff_engine: { action: 'diff', before: 'const x = 1;\n', after: 'const x = 2;\n' },
  build_engine: { action: 'build', language: 'node' },
  api_testing_engine: { action: 'request', url: 'https://example.com', method: 'GET', expectedStatus: 200, allowNetwork: true },
  database_testing_client: { action: 'connect', database: 'sqlite', path: '' },
  code_coverage_analyzer: { action: 'coverage', language: 'javascript' },
  performance_profiler: { action: 'profile', language: 'javascript', path: 'main.js', code: 'for (let i = 0; i < 100000; i++) Math.sqrt(i);' },
  dependency_vulnerability_scanner: { action: 'scan', manager: 'npm', allowNetwork: true },
  secret_scanner: { action: 'scan' },
  software_license_scanner: { action: 'scan', manager: 'npm' },
  sbom_generator: { action: 'generate', manager: 'npm' },
  code_signing_integrity_checker: { action: 'sign', files: { 'hello.txt': 'Hello from Arix Tool' } },
  multi_language_runtime_manager: { action: 'list' }
};

function setStatus(element, message, good = null) {
  element.textContent = message;
  element.classList.remove('good', 'bad');
  if (good === true) element.classList.add('good');
  if (good === false) element.classList.add('bad');
}

async function copyText(button, text, originalLabel) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = originalLabel; }, 2000);
  } catch {
    button.textContent = 'Copy failed';
    setTimeout(() => { button.textContent = originalLabel; }, 2000);
  }
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false && state.apiKey) headers.Authorization = `Bearer ${state.apiKey}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { ...options, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || `HTTP ${response.status}`);
    error.status = response.status;
    error.payload = data;
    throw error;
  }
  return { status: response.status, data };
}

async function loadHealth() {
  const status = $('serviceStatus');
  try {
    const { data } = await api('/api/v1/health', { auth: false });
    const redisOk = data.redis === 'PONG';
    const runnerOnline = data.runner?.online === true;
    status.innerHTML = `<i></i> ${redisOk ? 'API online' : 'Needs configuration'}`;
    status.classList.toggle('bad', !redisOk);
    $('metricRunner').textContent = runnerOnline ? 'Online' : 'Offline';
    $('metricRunner').classList.toggle('good', runnerOnline);
    $('metricRunner').classList.toggle('bad', !runnerOnline);
    const queue = data.queue ? ` · Queue ${data.queue.depth}/${data.queue.limit}` : '';
    $('metricRunnerDetail').textContent = (runnerOnline ? `Runner ${data.runner.runnerId}` : 'Docker worker not connected') + queue;
    $('toolCount').textContent = data.toolCount ?? 33;
  } catch (error) {
    const payload = error.payload || {};
    const label = payload.redis === 'unreachable' ? 'Redis unreachable' : payload.status === 'configuration_required' ? 'Needs configuration' : 'Service unavailable';
    status.innerHTML = `<i></i> ${label}`;
    status.classList.add('bad');
    $('metricRunner').textContent = 'Offline';
    $('metricRunner').classList.remove('good');
    $('metricRunner').classList.add('bad');
    $('metricRunnerDetail').textContent = payload.redisError || error.message;
  }
}

async function loadCatalog() {
  try {
    const { data } = await api('/api/v1/tools', { auth: false });
    state.tools = data.tools || [];
    $('toolCount').textContent = data.count ?? state.tools.length;
    const select = $('toolSelect');
    select.innerHTML = '';
    for (const tool of state.tools) {
      const option = document.createElement('option');
      option.value = tool.name;
      option.textContent = tool.title;
      select.append(option);
    }
    renderCatalog();
    updateExample();
  } catch (error) {
    $('toolCatalog').textContent = `Could not load catalog: ${error.message}`;
  }
}

function renderCatalog() {
  const target = $('toolCatalog');
  target.innerHTML = '';
  state.tools.forEach((tool, index) => {
    const item = document.createElement('article');
    item.className = 'catalog-item';
    const number = document.createElement('span');
    number.className = 'catalog-number';
    number.textContent = String(index + 1).padStart(2, '0');
    const copy = document.createElement('div');
    copy.className = 'catalog-copy';
    const title = document.createElement('strong');
    title.textContent = tool.title;
    const description = document.createElement('p');
    description.textContent = tool.description;
    const tag = document.createElement('span');
    tag.className = `catalog-tag ${tool.requiresRunner ? '' : 'direct'}`;
    tag.textContent = tool.requiresRunner ? 'DOCKER WORKER' : 'DIRECT API';
    copy.append(title, description, tag);
    item.append(number, copy);
    target.append(item);
  });
}

function updateExample() {
  const toolName = $('toolSelect').value;
  const tool = state.tools.find((item) => item.name === toolName);
  $('toolDescription').textContent = tool ? tool.description : '';
  $('toolInput').value = JSON.stringify(examples[toolName] || { action: 'run' }, null, 2);
}

async function loadUsage() {
  if (!state.apiKey) {
    $('metricCalls').textContent = '—';
    $('metricLimit').textContent = '—';
    $('metricRemaining').textContent = '—';
    $('metricMonth').textContent = 'Connect an API key to load usage';
    $('usageBar').style.width = '0%';
    $('usagePercent').textContent = '—';
    return;
  }
  try {
    const { data } = await api('/api/v1/usage');
    const usage = data.usage;
    $('metricCalls').textContent = usage.toolCalls.toLocaleString();
    $('metricLimit').textContent = usage.monthlyLimit.toLocaleString();
    $('metricRemaining').textContent = usage.remaining.toLocaleString();
    $('metricMonth').textContent = `${usage.month} · ${usage.tier} tier`;
    const pct = usage.monthlyLimit ? Math.min(100, usage.toolCalls / usage.monthlyLimit * 100) : 0;
    $('usageBar').style.width = `${pct}%`;
    $('usagePercent').textContent = `${pct.toFixed(1)}%`;
    setStatus($('keyStatus'), `Connected · ${usage.label} · ${usage.requestsPerMinute} requests/min`, true);
  } catch (error) {
    setStatus($('keyStatus'), error.message, false);
  }
}

async function connectKey() {
  const key = $('apiKey').value.trim();
  if (!key) return setStatus($('keyStatus'), 'Enter an API key first.', false);
  state.apiKey = key;
  sessionStorage.setItem('arix_tool_key', key);
  try {
    const { data } = await api('/api/v1/usage');
    setStatus($('keyStatus'), `Connected · ${data.usage.label}`, true);
    await loadUsage();
    setStatus($('playgroundStatus'), 'API key connected. Select a tool and run a request.', true);
  } catch (error) {
    state.apiKey = '';
    sessionStorage.removeItem('arix_tool_key');
    setStatus($('keyStatus'), error.message, false);
  }
}

async function createKey() {
  const token = $('adminToken').value.trim();
  if (!token) return setStatus($('adminStatus'), 'Enter the admin provisioning token.', false);
  const allowedOrigin = $('allowedOrigin').value.trim();
  if (allowedOrigin && allowedOrigin !== '*') {
    try { new URL(allowedOrigin); } catch { return setStatus($('adminStatus'), 'Allowed origin must be a valid origin URL.', false); }
  }
  $('createKey').disabled = true;
  try {
    const body = {
      label: $('keyLabel').value.trim(),
      allowedOrigins: allowedOrigin ? [allowedOrigin] : [],
      networkAllowed: $('networkAccess').checked
    };
    const { data } = await api('/api/v1/admin/keys', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body, auth: false });
    $('createdKeyValue').textContent = data.apiKey;
    $('createdKeyBox').classList.remove('hidden');
    $('adminToken').value = '';
    setStatus($('adminStatus'), `Created ${data.key.id}. Copy the API key now; it is shown only once.`, true);
    state.apiKey = data.apiKey;
    $('apiKey').value = data.apiKey;
    sessionStorage.setItem('arix_tool_key', data.apiKey);
    await loadUsage();
  } catch (error) {
    setStatus($('adminStatus'), error.message, false);
  } finally { $('createKey').disabled = false; }
}

function showResponse(data, status, meta) {
  state.lastResponse = data;
  $('toolResponse').textContent = JSON.stringify(data, null, 2);
  $('responseCode').textContent = status;
  $('responseCode').classList.toggle('success', status === '200 OK' || status === '202 ACCEPTED' || status === 'COMPLETED');
  $('responseCode').classList.toggle('error', status.includes('ERROR') || status.includes('FAILED') || status.includes('503'));
  $('responseMeta').textContent = meta;
}

async function runTool() {
  if (!state.apiKey) return setStatus($('playgroundStatus'), 'Connect an API key first.', false);
  const toolName = $('toolSelect').value;
  let input;
  try { input = JSON.parse($('toolInput').value); }
  catch { return setStatus($('playgroundStatus'), 'The input must be valid JSON.', false); }
  $('runTool').disabled = true;
  $('runTool').textContent = 'Running…';
  setStatus($('playgroundStatus'), 'Sending request to Arix Tool…');
  const started = performance.now();
  try {
    const { data, status } = await api(`/api/v1/tools/${encodeURIComponent(toolName)}`, { method: 'POST', body: input });
    if (status === 202 && data.jobId) {
      showResponse(data, '202 ACCEPTED', `Queued · job ${data.jobId.slice(0, 10)}…`);
      setStatus($('playgroundStatus'), 'Job accepted. Polling for completion…', true);
      let finished = false;
      for (let attempt = 0; attempt < 45; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const response = await api(data.statusUrl || `/api/v1/jobs/${data.jobId}`);
        const job = response.data.job;
        showResponse(job, job.status.toUpperCase(), `Job ${job.id} · ${job.status}`);
        if (job.status === 'completed') {
          setStatus($('playgroundStatus'), 'Execution completed.', true);
          finished = true;
          break;
        }
        if (job.status === 'failed') {
          setStatus($('playgroundStatus'), job.error?.message || 'Execution failed.', false);
          finished = true;
          break;
        }
      }
      if (!finished) {
        setStatus($('playgroundStatus'), `Job ${data.jobId.slice(0, 10)}… is still running. Poll ${data.statusUrl || `/api/v1/jobs/${data.jobId}`} to check later.`, null);
      }
    } else {
      showResponse(data, `${status} OK`, `Completed in ${(performance.now() - started).toFixed(0)} ms`);
      setStatus($('playgroundStatus'), 'Tool call completed.', true);
    }
    await loadUsage();
  } catch (error) {
    showResponse(error.payload || { error: error.message }, `${error.status || 500} ERROR`, 'Request failed');
    setStatus($('playgroundStatus'), error.message, false);
    await loadUsage();
  } finally {
    $('runTool').disabled = false;
    $('runTool').innerHTML = 'Run tool <span>→</span>';
  }
}

$('connectKey').addEventListener('click', connectKey);
$('createKey').addEventListener('click', createKey);
$('clearKey').addEventListener('click', () => {
  state.apiKey = '';
  $('apiKey').value = '';
  sessionStorage.removeItem('arix_tool_key');
  setStatus($('keyStatus'), 'API key cleared.');
  loadUsage();
});
$('toggleKey').addEventListener('click', () => { $('apiKey').type = $('apiKey').type === 'password' ? 'text' : 'password'; });
$('toolSelect').addEventListener('change', updateExample);
$('resetInput').addEventListener('click', updateExample);
$('runTool').addEventListener('click', runTool);
$('copyCreatedKey').addEventListener('click', () => copyText($('copyCreatedKey'), $('createdKeyValue').textContent, 'Copy key'));
$('copyResponse').addEventListener('click', () => { if (state.lastResponse) copyText($('copyResponse'), JSON.stringify(state.lastResponse, null, 2), 'Copy response'); });
$('copySnippet').addEventListener('click', () => copyText($('copySnippet'), $('integrationSnippet').innerText, 'Copy snippet'));

if (state.apiKey) $('apiKey').value = state.apiKey;
loadHealth();
loadCatalog();
if (state.apiKey) connectKey();
setInterval(loadHealth, 15000);

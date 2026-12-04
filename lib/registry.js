const text = (description) => ({ type: 'string', description });
const integer = (description, minimum) => ({ type: 'integer', minimum, description });
const strings = (description) => ({ type: 'array', items: { type: 'string' }, description });
const object = (description) => ({ type: 'object', description });

const runnerTool = (name, title, description, category, schema = {}) => {
  const properties = {
    action: schema.actions
      ? { type: 'string', enum: schema.actions, description: schema.actionDescription || 'Operation to perform.' }
      : text(schema.actionDescription || 'Operation to perform; see docs/API.md for supported actions.'),
    projectId: text('Isolated workspace identifier; defaults to default.'),
    timeoutMs: integer('Execution timeout in milliseconds (1,000–60,000).', 1000),
    allowNetwork: { type: 'boolean', description: 'Request outbound network access; requires explicit permission on this API key.' },
    ...(schema.properties || {})
  };
  return {
    name, title, description, category, requiresRunner: true,
    inputSchema: {
      type: 'object',
      properties,
      required: ['action', ...(schema.required || [])],
      additionalProperties: true
    }
  };
};

export const TOOLS = [
  {
    name: 'file_system_manager', title: 'File System Manager', category: 'workspace', requiresRunner: false,
    description: 'Read, write, list, move, stat and delete files in an isolated per-key Redis-backed project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write', 'delete', 'move', 'stat'] },
        projectId: text('Workspace identifier; defaults to default.'),
        path: text('Workspace-relative file path.'),
        content: text('Text content to write.'),
        from: text('Source path for move.'),
        to: text('Destination path for move.'),
        prefix: text('Optional directory prefix for list.'),
        overwrite: { type: 'boolean', description: 'Allow move to replace an existing destination.' }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  runnerTool('terminal_executor', 'Terminal Executor', 'Execute a command in a short-lived, resource-limited Docker sandbox. Network access is off unless the API key explicitly allows it.', 'execution', {
    actions: ['run'], properties: { command: text('Shell command to execute in the project workspace.') }, required: ['command']
  }),
  runnerTool('process_manager', 'Process Manager', 'Start, inspect and stop isolated background processes in named sandbox containers.', 'execution', {
    actions: ['start', 'status', 'stop', 'list'], properties: { command: text('Command to run for start.'), processId: text('Process identifier for status/stop.') }
  }),
  runnerTool('sandbox_runtime', 'Sandbox Runtime', 'Run generated code in an isolated container with CPU, memory, process and filesystem limits.', 'execution', {
    actions: ['run'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, code: text('Source code to execute.'), filename: text('Workspace-relative source filename.'), path: text('Workspace-relative source path.') }, required: ['code']
  }),
  runnerTool('container_runtime', 'Container Runtime', 'Inspect runner capabilities and execute work in the managed sandbox image; arbitrary host Docker access is not exposed.', 'execution', {
    actions: ['capabilities', 'info', 'create', 'list', 'status', 'stop', 'run'], properties: { command: text('Command to run in a managed persistent sandbox; required for create/run.'), processId: text('Managed container identifier for status/stop.') }
  }),
  runnerTool('python_runtime', 'Python Runtime', 'Run Python scripts with the sandbox Python interpreter and installed developer tooling.', 'runtime', {
    actions: ['run'], properties: { code: text('Python source code.'), filename: text('Workspace-relative Python filename.'), path: text('Workspace-relative Python file path.') }
  }),
  runnerTool('javascript_runtime', 'JavaScript Runtime', 'Run JavaScript using the sandbox Node.js runtime.', 'runtime', {
    actions: ['run'], properties: { code: text('JavaScript source code.'), filename: text('Workspace-relative JavaScript filename.'), path: text('Workspace-relative JavaScript file path.') }
  }),
  runnerTool('browser_runtime', 'Browser Runtime', 'Run headless Chromium automation with Playwright inside the sandbox; external navigation requires network permission and public-address checks.', 'runtime', {
    actions: ['navigate'], properties: { url: text('HTTP(S) target URL.'), command: text('Optional local server start command.'), waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle', 'commit'] }, selector: text('Optional CSS selector whose match count is returned.'), screenshot: { type: 'boolean', description: 'Return a bounded base64 PNG screenshot.' } }, required: ['url']
  }),
  runnerTool('compiler_engine', 'Compiler Engine', 'Compile TypeScript, Python, Java, C and C++ or syntax-check JavaScript and other supported languages.', 'build', {
    actions: ['check', 'compile'], properties: { language: { type: 'string', enum: ['javascript', 'typescript', 'python', 'java', 'c', 'cpp'] }, code: text('Source code to compile/check.'), path: text('Workspace-relative source file.'), outDir: text('Workspace-relative output directory; defaults to build.') }
  }),
  runnerTool('transpiler', 'Transpiler', 'Transpile TypeScript to JavaScript using the locally installed TypeScript compiler.', 'build', {
    actions: ['transpile'], properties: { code: text('TypeScript source code.'), path: text('Workspace-relative TypeScript source file.'), outDir: text('Workspace-relative output directory; defaults to dist.') }
  }),
  runnerTool('package_manager', 'Package Manager', 'Install, remove or inspect npm and pip dependencies; downloads require key-level network permission.', 'dependencies', {
    actions: ['install', 'add', 'remove', 'uninstall', 'list', 'ci'], properties: { manager: { type: 'string', enum: ['npm', 'pip'] }, packages: strings('Package names to install or remove.'), package: text('Single package name.') }
  }),
  runnerTool('dependency_resolver', 'Dependency Resolver', 'Check installed dependency consistency or resolve compatible npm/Python dependency versions against package registries.', 'dependencies', {
    actions: ['check', 'resolve'], properties: { manager: { type: 'string', enum: ['npm', 'pip'] }, manifest: text('Python requirements file for resolution, such as requirements.txt.'), packages: strings('Optional package names to resolve.') }
  }),
  runnerTool('code_formatter', 'Code Formatter', 'Format JavaScript, TypeScript, JSON, CSS, HTML and Python files using Prettier or Ruff.', 'quality', {
    actions: ['format', 'check'], properties: { language: { type: 'string', enum: ['javascript', 'typescript', 'python', 'json', 'css', 'html'] }, files: strings('Workspace-relative files to format/check.'), code: text('Optional source to save before formatting.'), path: text('Single workspace-relative file.') }
  }),
  runnerTool('code_linter', 'Code Linter', 'Lint JavaScript/TypeScript and Python files using ESLint or Ruff.', 'quality', {
    actions: ['lint'], properties: { language: { type: 'string', enum: ['javascript', 'typescript', 'python'] }, files: strings('Workspace-relative files to lint.'), code: text('Optional source to save before linting.'), path: text('Single workspace-relative file.') }
  }),
  runnerTool('type_checker', 'Type Checker', 'Run TypeScript compiler checks or Python mypy checks.', 'quality', {
    actions: ['check'], properties: { language: { type: 'string', enum: ['typescript', 'python'] }, files: strings('Workspace-relative files to check.'), code: text('Optional source to save before checking.'), path: text('Single workspace-relative file.') }
  }),
  runnerTool('static_code_analyzer', 'Static Code Analyzer', 'Run ESLint security-oriented rules or Bandit analysis for Python without executing the application.', 'quality', {
    actions: ['analyze'], properties: { language: { type: 'string', enum: ['javascript', 'typescript', 'python'] }, files: strings('Workspace-relative files to analyze.'), path: text('Single workspace-relative file.') }
  }),
  runnerTool('unit_test_runner', 'Unit Test Runner', 'Run Node.js built-in tests or pytest in the sandbox.', 'testing', {
    actions: ['run'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, args: strings('Optional test-runner arguments.'), command: text('Optional explicit command to run instead of the default test runner.') }
  }),
  runnerTool('integration_test_runner', 'Integration Test Runner', 'Run a configured npm test script, pytest suite or supplied integration command in the sandbox.', 'testing', {
    actions: ['run'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, script: text('npm script name to run.'), command: text('Explicit integration-test command.'), args: strings('Optional test-runner arguments.') }
  }),
  runnerTool('end_to_end_test_runner', 'End-to-End Test Runner', 'Run Playwright Test or a supplied end-to-end command inside the sandbox.', 'testing', {
    actions: ['run'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, command: text('Explicit end-to-end test command.'), args: strings('Optional Playwright/pytest arguments.') }
  }),
  runnerTool('debugger', 'Debugger', 'Run with Node or Python diagnostic tracing and return structured stdout/stderr and exit status; non-interactive.', 'quality', {
    actions: ['debug'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, code: text('Optional source code to save before tracing.'), path: text('Workspace-relative source file.') }
  }),
  runnerTool('git_engine', 'Git Engine', 'Initialize, inspect, diff, log, add and commit changes in the local project repository; remote push is not exposed.', 'version-control', {
    actions: ['init', 'status', 'diff', 'log', 'add', 'commit'], properties: { message: text('Commit message.'), limit: integer('Maximum commits in log.', 1) }
  }),
  runnerTool('code_diff_engine', 'Code Diff Engine', 'Generate a unified text diff between supplied before/after content.', 'version-control', {
    actions: ['diff'], properties: { before: text('Original text.'), after: text('Updated text.'), beforeLabel: text('Optional original label.'), afterLabel: text('Optional updated label.') }
  }),
  runnerTool('build_engine', 'Build Engine', 'Run the configured npm build, TypeScript build, Python compilation or a supplied build command.', 'build', {
    actions: ['build'], properties: { language: { type: 'string', enum: ['node', 'javascript', 'typescript', 'python'] }, command: text('Optional explicit build command.') }
  }),
  runnerTool('api_testing_engine', 'API Testing Engine', 'Send HTTP requests and validate status/headers/body; requires network permission and rejects private/metadata destinations.', 'testing', {
    actions: ['request'], properties: { url: text('Public HTTP(S) API endpoint.'), method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] }, headers: object('HTTP request headers.'), body: { description: 'Request body as text or JSON.' }, expectedStatus: integer('Optional expected HTTP status code.', 100) }, required: ['url']
  }),
  runnerTool('database_testing_client', 'Database Testing Client', 'Test SQLite, PostgreSQL or MySQL connectivity with a read-only SELECT 1 check.', 'testing', {
    actions: ['connect'], properties: { database: { type: 'string', enum: ['sqlite', 'postgres', 'mysql'] }, path: text('Workspace-relative SQLite file path.'), connectionString: text('PostgreSQL/MySQL connection string; treated as sensitive job input.') }
  }),
  runnerTool('code_coverage_analyzer', 'Code Coverage Analyzer', 'Run Node test coverage or Python coverage/pytest and return available coverage summaries.', 'quality', {
    actions: ['coverage'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, args: strings('Optional test arguments.') }
  }),
  runnerTool('performance_profiler', 'Performance Profiler', 'Profile a Node or Python program using built-in CPU profiling tools.', 'quality', {
    actions: ['profile'], properties: { language: { type: 'string', enum: ['javascript', 'python'] }, code: text('Optional source code to save before profiling.'), path: text('Workspace-relative source file.') }
  }),
  runnerTool('dependency_vulnerability_scanner', 'Dependency Vulnerability Scanner', 'Run npm audit or pip-audit against dependency manifests; current advisory lookup requires network permission.', 'security', {
    actions: ['scan'], properties: { manager: { type: 'string', enum: ['npm', 'pip'] } }
  }),
  runnerTool('secret_scanner', 'Secret Scanner', 'Scan workspace files with detect-secrets and return detector/file/line metadata.', 'security', { actions: ['scan'] }),
  runnerTool('software_license_scanner', 'Software License Scanner', 'Inventory npm dependency licenses or Python distribution license metadata.', 'compliance', {
    actions: ['scan'], properties: { manager: { type: 'string', enum: ['npm', 'pip'] } }
  }),
  runnerTool('sbom_generator', 'Software Bill of Materials Generator', 'Generate CycloneDX JSON software bills of materials for npm or Python environments.', 'compliance', {
    actions: ['generate'], properties: { manager: { type: 'string', enum: ['npm', 'pip'] } }
  }),
  {
    name: 'code_signing_integrity_checker', title: 'Code Signing and Integrity Checker', category: 'security', requiresRunner: false,
    description: 'Create or verify HMAC-SHA256 signatures over a canonical file set using the server-side ARIX_SIGNING_SECRET.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['sign', 'verify'] }, files: { type: 'object', additionalProperties: { type: 'string' } }, content: text('Single content string to sign or verify.'), signature: text('HMAC-SHA256 signature to verify.') }, required: ['action'], additionalProperties: false }
  },
  runnerTool('multi_language_runtime_manager', 'Multi-Language Runtime Manager', 'Report installed runtime versions and available compiler/package-manager executables.', 'runtime', {
    actions: ['list', 'inspect'], actionDescription: 'List installed runtimes and tool versions.'
  })
];

export const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export function publicToolList() {
  return TOOLS.map(({ name, title, description, category, requiresRunner, inputSchema }) => ({ name, title, description, category, requiresRunner, inputSchema }));
}

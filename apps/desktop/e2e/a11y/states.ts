// The accessibility state list (T43, architecture section 8.7): every page and component state
// axe checks, in the light and the dark theme (`t43-a11y.e2e.ts`). `states.test.ts` compares it
// with what the renderer registers: every settings page, rail and dock panel, dialog (each file
// that renders `<Dialog>`) and transcript row kind (`ROW_KINDS` of `transcript/row-label.ts`)
// needs an entry here, so a new page or row fails the check until it is listed and reached.
//
// Add a state: an entry here (`id` by its area; `source` for a dialog's file, `page` for a
// settings page, `panel` for a panel, `row` for a row kind) and a `checkState(page, id)` call in
// the journey of `t43-a11y.e2e.ts` that reaches it.

export type A11yArea = 'window' | 'settings' | 'row' | 'approval' | 'panel' | 'dialog' | 'state';

interface Base {
  readonly id: string;
  readonly area: A11yArea;
  /** What is on screen. */
  readonly note: string;
  /**
   * The platforms whose journey reaches the state (all when absent): a state only a test
   * skipped elsewhere reaches is checked there and not required on the others.
   */
  readonly platforms?: readonly ('darwin' | 'linux' | 'win32')[];
}

export type A11yState =
  | (Base & { readonly area: 'window' | 'approval' | 'state' })
  | (Base & { readonly area: 'settings'; readonly page: string })
  | (Base & { readonly area: 'panel'; readonly panel: string })
  | (Base & { readonly area: 'dialog'; readonly source: string })
  | (Base & { readonly area: 'row'; readonly row: string });

export const A11Y_STATES = [
  {
    id: 'state:goal-tray',
    area: 'state',
    note: 'Persistent goal contract, controls and event disclosure',
  },
  {
    id: 'state:provider-quota',
    area: 'state',
    note: 'Exhausted provider quota and recovery action in the transcript',
  },
  {
    id: 'dialog:schedule-calendar',
    area: 'dialog',
    source: 'automations/ScheduleDatePicker.tsx',
    note: 'Keyboard-operable calendar and time entry',
  },
  { id: 'window:automations', area: 'window', note: 'Application-wide local schedules and inbox' },
  {
    id: 'dialog:automation-editor',
    area: 'dialog',
    source: 'automations/AutomationEditor.tsx',
    note: 'Schedule, execution scope and budget',
  },
  {
    id: 'dialog:automation-detail',
    area: 'dialog',
    source: 'automations/AutomationsPage.tsx',
    note: 'Saved schedule detail and management actions',
  },
  {
    id: 'state:verification-receipt',
    area: 'state',
    note: 'An expanded Core verification result with source and scope in completed work',
  },
  {
    id: 'approval:git-handoff',
    area: 'approval',
    note: 'Manual system Git setup and an explicit recheck in the current checkout',
  },
  {
    id: 'approval:project-wheel',
    area: 'approval',
    note: 'Local wheel, project interpreter, integrity and destination before native consent',
  },
  {
    id: 'approval:node-preparation',
    area: 'approval',
    note: 'Scoped Node installation, including distribution identity and verification details',
  },
  {
    id: 'approval:preparation',
    area: 'approval',
    note: 'Idle session with a scoped Git initialization proposal',
  },
  // Windows.
  { id: 'window:welcome', area: 'window', note: 'main window without a workspace' },
  { id: 'state:composer-add', area: 'state', note: 'Grouped composer actions' },
  { id: 'state:composer-mentions', area: 'state', note: 'File and resource suggestions' },
  { id: 'state:composer-commands', area: 'state', note: 'Command suggestions by source' },
  { id: 'window:new-session', area: 'window', note: 'new session form of an open workspace' },
  {
    id: 'window:onboarding-welcome',
    area: 'window',
    note: 'the first-run guide’s welcome over the inert workbench (ADR-0110)',
  },
  {
    id: 'window:onboarding-connect',
    area: 'window',
    note: 'the first-run guide’s "Connect a model" card with quick-setup tiles',
  },
  { id: 'window:tool', area: 'window', note: 'a detached tool with return and pin controls' },
  { id: 'window:conversation', area: 'window', note: 'a session after a turn, sidebar and rail' },
  {
    id: 'window:message-search',
    area: 'window',
    note: 'indexed message results in the search dialog',
  },
  // Workbench settings: the settings view, its search results and each registered page.
  {
    id: 'window:settings',
    area: 'window',
    note: 'settings as a view of the workbench (ADR-0101)',
  },
  {
    id: 'state:settings-search',
    area: 'state',
    note: 'settings search results in the page area with a keyboard-selected option',
  },
  {
    id: 'settings:terminal',
    area: 'settings',
    page: 'terminal',
    note: 'Default terminal and cursor style',
  },
  {
    id: 'state:prediction-statistics',
    area: 'state',
    note: 'Expanded window-local prediction statistics and diagnostic controls',
  },
  { id: 'settings:general', area: 'settings', page: 'general', note: 'General' },
  {
    id: 'settings:markdown',
    area: 'settings',
    page: 'markdown',
    note: 'Local Markdown image handling and reference paths',
  },
  {
    id: 'state:accent-palette',
    area: 'state',
    note: 'Custom accent palette with named shades and a hex field',
  },
  { id: 'settings:appearance', area: 'settings', page: 'appearance', note: 'Appearance' },
  {
    id: 'settings:voice',
    area: 'settings',
    page: 'voice',
    note: 'Voice input (microphone, models, custom words)',
  },
  { id: 'settings:providers', area: 'settings', page: 'providers', note: 'Models and providers' },
  { id: 'settings:permissions', area: 'settings', page: 'permissions', note: 'Permissions' },
  { id: 'settings:sandbox', area: 'settings', page: 'sandbox', note: 'Sandbox' },
  { id: 'settings:proxy', area: 'settings', page: 'proxy', note: 'Proxy (detected system proxy)' },
  {
    id: 'settings:git',
    area: 'settings',
    page: 'git',
    note: 'Git (branches, push and pull, commits)',
  },
  {
    id: 'settings:computer',
    area: 'settings',
    page: 'computer',
    note: 'Native desktop permissions and connection',
  },
  {
    id: 'settings:browser',
    area: 'settings',
    page: 'browser',
    note: 'Browser: the agent, browsing data and Chrome sign-ins, pages (B5.5)',
  },
  { id: 'settings:agents', area: 'settings', page: 'agents', note: 'Subagents' },
  {
    id: 'settings:skills',
    area: 'settings',
    page: 'skills',
    note: 'Skills and plugins with an installed plugin (off)',
  },
  {
    id: 'state:package-uninstall',
    area: 'state',
    note: 'Skills and plugins: an installed package asking once more before uninstalling',
  },
  {
    id: 'state:market-list',
    area: 'state',
    note: 'Pi package market: search, categories with counts, sort and the list (ADR-0102)',
  },
  { id: 'state:market-detail', area: 'state', note: 'Pi package market: a package and its README' },
  { id: 'state:market-empty', area: 'state', note: 'Pi package market: no package matches' },
  {
    id: 'state:market-offline',
    area: 'state',
    note: 'Pi package market: the cached catalog while the registry is unreachable',
  },
  {
    id: 'state:market-error',
    area: 'state',
    note: 'Pi package market: no catalog yet and the registry unreachable',
  },
  {
    id: 'settings:instructions',
    area: 'settings',
    page: 'instructions',
    note: 'Instructions: PiArc’s global AGENTS.md in the data directory, missing until saved (ADR-0145)',
  },
  {
    id: 'settings:memory',
    area: 'settings',
    page: 'memory',
    note: 'Memory: the switches and the empty list of a workspace (T47)',
  },
  {
    id: 'settings:environments',
    area: 'settings',
    page: 'environments',
    note: 'Workspace environment catalog',
  },
  { id: 'settings:mcp', area: 'settings', page: 'mcp', note: 'MCP servers' },
  {
    id: 'settings:lsp',
    area: 'settings',
    page: 'lsp',
    note: 'Code intelligence (language servers)',
  },
  { id: 'settings:usage', area: 'settings', page: 'usage', note: 'Usage' },
  {
    id: 'settings:diagnostics',
    area: 'settings',
    page: 'diagnostics',
    note: 'Configuration diagnostics',
  },
  {
    id: 'settings:data',
    area: 'settings',
    page: 'data',
    note: 'Data management: archived sessions, archive or delete all, export',
  },
  {
    id: 'state:data-archived',
    area: 'state',
    note: 'Data management: the archived sessions grouped by project, with search and filter',
  },
  {
    id: 'settings:about',
    area: 'settings',
    page: 'about',
    note: 'About: version, update status and notes, versions of the parts, resources',
  },
  { id: 'settings:shortcuts', area: 'settings', page: 'shortcuts', note: 'Keyboard shortcuts' },
  // Transcript rows, one per row kind.
  { id: 'row:userMessage', area: 'row', row: 'userMessage', note: 'a sent message' },
  {
    id: 'row:optimistic',
    area: 'row',
    row: 'optimistic',
    note: 'a message Core did not take (not delivered, resend)',
  },
  { id: 'row:agentMessage', area: 'row', row: 'agentMessage', note: 'a reply with Markdown' },
  { id: 'row:reasoning', area: 'row', row: 'reasoning', note: 'a finished thinking block' },
  { id: 'row:work', area: 'row', row: 'work', note: 'a completed turn’s expandable process' },
  { id: 'row:group', area: 'row', row: 'group', note: 'a tool group (Read, Grep)' },
  { id: 'row:commandExecution', area: 'row', row: 'commandExecution', note: 'a Bash card' },
  {
    id: 'row:fileChange',
    area: 'row',
    row: 'fileChange',
    note: 'a file change card with its diff',
  },
  { id: 'row:error', area: 'row', row: 'error', note: 'an error card (authentication)' },
  {
    id: 'row:uncertain',
    area: 'row',
    row: 'uncertain',
    note: 'outcome unknown after the Agent Host died',
  },
  { id: 'row:working', area: 'row', row: 'working', note: 'the working row during a turn' },
  {
    id: 'row:permissionModeChanged',
    area: 'row',
    row: 'permissionModeChanged',
    note: 'a mode change record',
  },
  {
    id: 'row:contextCompaction',
    area: 'row',
    row: 'contextCompaction',
    note: 'a compaction note after /compact',
  },
  { id: 'row:reminder', area: 'row', row: 'reminder', note: 'a reminder in the detailed view' },
  { id: 'row:subagent', area: 'row', row: 'subagent', note: 'a subagent card' },
  { id: 'row:webSearch', area: 'row', row: 'webSearch', note: 'a web search with its sources' },
  {
    id: 'row:mediaGeneration',
    area: 'row',
    row: 'mediaGeneration',
    note: 'authorized generation with a truthful progress indicator',
  },
  {
    id: 'state:generated-media',
    area: 'state',
    note: 'original playable media with keyboard-accessible actions',
  },
  { id: 'row:browser', area: 'row', row: 'browser', note: 'a Browser call with its screenshot' },
  { id: 'row:todo', area: 'row', row: 'todo', note: 'the task card (TodoWrite)' },
  { id: 'row:plan', area: 'row', row: 'plan', note: 'a submitted plan (ExitPlanMode)' },
  {
    id: 'row:question',
    area: 'row',
    row: 'question',
    note: 'an answered question (AskUserQuestion)',
  },
  { id: 'row:nextSteps', area: 'row', row: 'nextSteps', note: 'suggested next steps' },
  // Approval cards: the four kinds of section 8.2 and the plan card.
  { id: 'approval:command', area: 'approval', note: 'command card' },
  { id: 'approval:fileChange', area: 'approval', note: 'file change card with its diff' },
  { id: 'approval:permissionExpansion', area: 'approval', note: 'directory outside the workspace' },
  { id: 'approval:elicitation', area: 'approval', note: 'MCP server input request' },
  {
    id: 'dialog:elicitation',
    area: 'dialog',
    source: 'approvals/ElicitationCard.tsx',
    note: 'MCP elicitation form or URL',
  },
  { id: 'approval:question', area: 'approval', note: 'question form' },
  { id: 'approval:plan', area: 'approval', note: 'plan card' },
  {
    id: 'state:tool-chooser',
    area: 'state',
    note: 'the session tool chooser before a tool is opened',
  },
  { id: 'state:panel-placement', area: 'state', note: 'keyboard-operated panel placement picker' },
  { id: 'state:browser-tab-menu', area: 'state', note: 'browser tab actions for the focused tab' },
  { id: 'state:tool-tabs', area: 'state', note: 'a group with active and inactive tool tabs' },
  // Session rail sections and independent tool tiles, one per registered panel.
  { id: 'panel:context', area: 'panel', panel: 'context', note: 'context card' },
  { id: 'panel:usage', area: 'panel', panel: 'usage', note: 'usage card' },
  { id: 'panel:tasks', area: 'panel', panel: 'tasks', note: 'task list card' },
  { id: 'panel:plan', area: 'panel', panel: 'plan', note: 'plan panel' },
  {
    id: 'state:plan-comment',
    area: 'state',
    note: 'the comment field on a selected passage of the plan panel (ADR-0103)',
  },
  {
    id: 'panel:background-tasks-card',
    area: 'panel',
    panel: 'background-tasks-card',
    note: 'background tasks card',
  },
  {
    id: 'panel:background-tasks',
    area: 'panel',
    panel: 'background-tasks',
    note: 'background tasks panel with output',
  },
  { id: 'panel:changes-card', area: 'panel', panel: 'changes-card', note: 'changes card' },
  {
    id: 'panel:changes',
    area: 'panel',
    panel: 'changes',
    note: 'Changes panel with a comment being written and saved ones',
  },
  { id: 'panel:terminal', area: 'panel', panel: 'terminal', note: 'terminal panel' },
  {
    id: 'state:git-changes',
    area: 'state',
    note: 'Git tool in a repository: all changes against the base branch, files and commits',
  },
  {
    id: 'state:git-commit',
    area: 'state',
    note: 'Git tool: the Commit view with a staged file and the message box',
  },
  { id: 'state:git-branches', area: 'state', note: 'Git tool: the branch popup' },
  {
    id: 'state:browser-start',
    area: 'state',
    note: 'preview: the start page with a launch configuration and the focused address bar',
  },
  {
    id: 'state:browser-server-failed',
    area: 'state',
    note: 'preview: a development server that failed, with its last log lines and actions',
  },
  {
    id: 'state:browser-console',
    area: 'state',
    note: 'preview: the console drawer with a message, a warning and an uncaught error',
  },
  {
    id: 'state:git-log',
    area: 'state',
    note: 'Git tool: the Log view with the commit graph and the details of a commit',
  },
  { id: 'state:git-stashes', area: 'state', note: 'Git tool: a stash and its details' },
  {
    id: 'state:git-merge-view',
    area: 'state',
    note: 'Git tool: the three-way merge view of a conflicted file',
  },
  {
    id: 'state:git-pull-request',
    area: 'state',
    note: "Git tool: the Commit view with the branch's pull request on GitHub (fake gh)",
    // The fake gh is a script with a shebang: the GitHub journey is skipped on Windows.
    platforms: ['darwin', 'linux'],
  },
  {
    id: 'state:git-review-inline',
    area: 'state',
    note: 'Git tool: review findings under their lines in the diff',
    // The fake gh is a script with a shebang: the GitHub journey is skipped on Windows.
    platforms: ['darwin', 'linux'],
  },
  {
    id: 'state:git-review-list',
    area: 'state',
    note: 'Git tool: review findings as a list grouped by file',
    // The fake gh is a script with a shebang: the GitHub journey is skipped on Windows.
    platforms: ['darwin', 'linux'],
  },
  { id: 'panel:side-chat', area: 'panel', panel: 'side-chat', note: 'side conversation' },
  {
    id: 'state:md-read',
    area: 'state',
    note: 'Markdown reading with local images, math and footnotes',
  },
  {
    id: 'state:md-outline',
    area: 'state',
    note: 'hoverable heading rail and keyboard-operable document outline',
  },
  {
    id: 'state:md-code-language',
    area: 'state',
    note: 'searchable code card footer with language suggestions',
  },
  { id: 'state:md-live', area: 'state', note: 'live Markdown editor and its formatting controls' },
  { id: 'state:md-split', area: 'state', note: 'Markdown source alongside its rendered draft' },
  {
    id: 'dialog:md-image',
    area: 'dialog',
    source: 'files/markdown/MediaViewer.tsx',
    note: 'pan, zoom and rotate local Markdown images and rendered Mermaid diagrams',
  },
  { id: 'panel:files', area: 'panel', panel: 'files', note: 'workspace files tile' },
  { id: 'state:files-source', area: 'state', note: 'file tabs, source lines and the file tree' },
  {
    id: 'state:md-selection',
    area: 'state',
    note: 'formatting toolbar anchored to a real text selection',
  },
  {
    id: 'state:md-body-menu',
    area: 'state',
    note: 'contextual Markdown editing and clipboard actions',
  },
  {
    id: 'state:md-table-controls',
    area: 'state',
    note: 'row and column actions on an editable document table',
  },
  {
    id: 'state:md-slash',
    area: 'state',
    note: 'grouped document commands and the diagram submenu',
  },
  { id: 'state:files-editor', area: 'state', note: 'editable project file' },
  {
    id: 'dialog:files-discard',
    area: 'dialog',
    source: 'files/FilesPanel.tsx',
    note: 'dirty file close confirmation',
  },

  { id: 'panel:preview', area: 'panel', panel: 'preview', note: 'session preview tile' },
  {
    id: 'state:browser-human-step',
    area: 'state',
    note: 'background space requests a manual step',
  },
  {
    id: 'state:browser-handoff',
    area: 'state',
    note: 'explicit return and cancellation of a manual step',
  },
  {
    id: 'state:browser-selection',
    area: 'state',
    note: 'live multi-element selection tray',
  },
  {
    id: 'state:browser-picks',
    area: 'state',
    note: 'preview: frozen page, picked element outlined, its card beside it (B3.1)',
  },
  {
    id: 'state:browser-annotate',
    area: 'state',
    note: 'preview: frozen page, annotation tools, a numbered marker with its comment card (B3.3)',
  },
  {
    id: 'state:browser-region',
    area: 'state',
    note: 'preview: frozen page, a selected region with its card beside it (B3.4)',
  },
  {
    id: 'dialog:browser-annotate-discard',
    area: 'dialog',
    source: 'browser/AnnotateCanvas.tsx',
    note: 'leaving an annotation that is not in the conversation',
  },
  // Dialogs, one or more per file that renders `<Dialog>`.
  {
    id: 'dialog:global-search',
    area: 'dialog',
    source: 'shell/GlobalSearch.tsx',
    note: 'global search on its All tab: sessions, projects, actions and messages (Mod+K)',
  },
  { id: 'dialog:trust', area: 'dialog', source: 'shell/TrustDialog.tsx', note: 'trust a folder' },
  {
    id: 'dialog:global-search-commands',
    area: 'dialog',
    source: 'shell/GlobalSearch.tsx',
    note: 'global search on its Commands tab: actions with keys and the slash commands',
  },
  {
    id: 'dialog:global-search-shortcuts',
    area: 'dialog',
    source: 'shell/GlobalSearch.tsx',
    note: 'global search on its Shortcuts tab (Mod+/, /help)',
  },
  {
    id: 'dialog:output-style',
    area: 'dialog',
    source: 'shell/OutputStyleDialog.tsx',
    note: '/output-style',
  },
  {
    id: 'dialog:reasoning-effort',
    area: 'dialog',
    source: 'shell/ComposerModelPicker.tsx',
    note: 'the model’s supported reasoning levels',
  },
  {
    id: 'dialog:model-switch',
    area: 'dialog',
    source: 'shell/ModelMenus.tsx',
    note: 'the cost of switching models',
  },
  {
    id: 'dialog:rewind',
    area: 'dialog',
    source: 'changes/RewindDialog.tsx',
    note: 'rewind to a message',
  },
  {
    id: 'dialog:add-service',
    area: 'dialog',
    source: 'settings/ServiceChooser.tsx',
    note: 'add a model service',
  },
  {
    id: 'dialog:environment-edit',
    area: 'dialog',
    source: 'settings/EnvironmentsPage.tsx',
    note: 'Create or edit a workspace environment',
  },
  {
    id: 'state:environment-resources',
    area: 'state',
    note: 'Resource list for a single environment',
  },
  {
    id: 'dialog:environment-resource-edit',
    area: 'dialog',
    source: 'settings/EnvironmentResources.tsx',
    note: 'Create or edit resource metadata',
  },
  {
    id: 'dialog:environment-access',
    area: 'dialog',
    source: 'settings/EnvironmentResources.tsx',
    note: 'Scoped agent access to one resource',
  },
  {
    id: 'state:environment-resource-history',
    area: 'state',
    note: 'Non-secret operation receipts for one resource',
  },
  {
    id: 'dialog:mcp-add',
    area: 'dialog',
    source: 'settings/McpAddDialog.tsx',
    note: 'add an MCP server',
  },
  {
    id: 'dialog:package-install',
    area: 'dialog',
    source: 'settings/PluginsSection.tsx',
    note: 'install an extension package',
  },
  {
    id: 'dialog:chrome-import',
    area: 'dialog',
    source: 'settings/ChromeImportDialog.tsx',
    note: 'import sign-ins from Chrome (no Chrome in the test home)',
  },
  {
    id: 'dialog:sign-in',
    area: 'dialog',
    source: 'settings/SignInSection.tsx',
    note: 'sign in with a code',
  },
  {
    id: 'dialog:git-prompt',
    area: 'dialog',
    source: 'changes/git/GitPrompts.tsx',
    note: 'Git: a new branch name',
  },
  {
    id: 'dialog:git-history',
    area: 'dialog',
    source: 'changes/git/HistoryPrompts.tsx',
    note: 'Git: reset the branch to a commit',
  },
  {
    id: 'dialog:git-conflicts',
    area: 'dialog',
    source: 'changes/git/conflicts.tsx',
    note: 'Git: the conflicted files',
  },
  {
    id: 'dialog:git-merge-unresolved',
    area: 'dialog',
    source: 'changes/git/MergeView.tsx',
    note: 'Git: apply a merge result with conflicts left',
  },
  {
    id: 'dialog:git-rebase',
    area: 'dialog',
    source: 'changes/git/RebaseDialog.tsx',
    note: 'Git: an interactive rebase',
  },
  {
    id: 'dialog:git-pull-request',
    area: 'dialog',
    source: 'changes/git/PullRequest.tsx',
    note: 'Git: create a pull request',
    // The fake gh is a script with a shebang: the GitHub journey is skipped on Windows.
    platforms: ['darwin', 'linux'],
  },
  {
    id: 'dialog:terminal-text',
    area: 'dialog',
    source: 'terminal/TerminalPanel.tsx',
    note: 'the screen as text',
  },
  {
    id: 'dialog:snippet-preview',
    area: 'dialog',
    source: 'composer/Composer.tsx',
    note: 'the explicitly attached text snapshot',
  },
  // Empty and error states.
  {
    id: 'state:changes-empty',
    area: 'state',
    note: 'Changes panel of a session that changed nothing',
  },
  {
    id: 'state:conversation-loading',
    area: 'state',
    note: 'a session whose history is still being read: the placeholder',
  },
  {
    id: 'state:conversation-failed',
    area: 'state',
    note: 'a session whose history could not be read: the error with Retry',
  },
] as const satisfies readonly A11yState[];

export type A11yStateId = (typeof A11Y_STATES)[number]['id'];

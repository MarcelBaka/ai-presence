'use strict';
// Maps a tool name reported by any agent to a coarse activity category. Only the category is
// ever stored or published – never the tool input (paths, commands, URLs, queries).

const RULES = [
  ['mcp', /^(mcp__|call_mcp_tool$)/i],
  ['agent', /^(task|agent|define_subagent|invoke_subagent|manage_subagents|send_message|spawn_agent|subagent)$/i],
  ['plan', /^(todowrite|todo_write|update_plan|exitplanmode|enterplanmode|plan)$/i],
  ['edit', /^(edit|multiedit|write|notebookedit|apply_patch|write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content|create_file)$/i],
  ['search', /^(glob|grep|grep_search|find_by_name|codebase_search|list_dir|list_files|ls|toolsearch|search_files)$/i],
  ['read', /^(read|read_file|view_file|view_code_item|view_file_outline|notebookread)$/i],
  ['run', /^(bash|powershell|shell|shell_command|exec_command|local_shell|run_command|command_status|send_command_input|bashoutput|killshell|monitor|write_stdin|unified_exec)$/i],
  ['web', /^(webfetch|websearch|web_search|web_fetch|search_web|read_url_content|browser.*|open_browser_url)$/i],
];

function categorize(name) {
  if (typeof name !== 'string' || !name) return 'tool';
  for (const [cat, re] of RULES) if (re.test(name)) return cat;
  return 'tool';
}

module.exports = { categorize };

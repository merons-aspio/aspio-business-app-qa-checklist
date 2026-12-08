/**
 * Default AI-helper rules — one source of truth shared by the app (settings
 * dialog reset), the sync layer (first-run import) and the MCP endpoint
 * (fallback + validation instructions). Owner-editable at runtime; this is
 * only the default.
 */
export const DEFAULT_AI_RULE = `Rules for AI helpers when adding a checklist

1. Write for a manual tester who is not technical. Anyone on the team should be able to follow it without asking for help.
2. Use plain, everyday words. Say what to tap, click or type, and what should appear on the screen.
3. Never include anything related to code: no APIs, databases, endpoints, variables, file names, logs, branches, commits or developer terms.
4. One action per step, in the order a person would do it. Start each step with a verb, such as Open, Tap, Enter or Check.
5. Say what the tester should see when it works. Include any sample data they need, such as a test name or code.
6. Keep each checklist focused on one feature or change, and keep steps short.
7. Always set a priority: Critical, High, Medium or Low, based on how much the feature matters to customers.`;

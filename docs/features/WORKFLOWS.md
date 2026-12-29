# Reusable task workflows

In **Tools → Tasks & schedules** (or **Project → Tasks**), choose an example and
press **Load workflow**, or write your own instructions in **Task prompt**. A
workflow is a named prompt for one agent. For example, ask the agent to review
the latest changes, run relevant tests and explain any failures.

1. Review the prompt, agent and optional model. Examples use the current agent
   and model. Saved workflows restore the agent and model you chose.
2. Expand **Save as workflow**, give it a name and press **Save workflow**.
   Loading or saving only prepares the draft.
3. Choose **Queue task** to run once. To repeat it, expand **Make a schedule**,
   review the timing and select **Create schedule**. Enable the schedule if you
   want it to start automatically. Loading a workflow unchecks both activation
   and Telegram delivery. The timing controls are independent of the prompt.
4. To edit a saved workflow, load it, change the task and expand **Manage**.
   Choose **Update workflow** to replace it, or change the name to save a copy.
   Removing or editing a workflow leaves existing tasks and schedules unchanged.

Saved workflows are plain text in this browser’s local storage, separated by V4
account, host, environment and workspace path. Avoid entering secrets. Clearing
site storage removes these templates. The server keeps queued tasks and
schedules independently.

Each run uses the [workspace task service](HERMES_T3_WORKSPACE.md#tasks-and-schedules)
and the selected agent's permissions. Steps written in the prompt guide that
agent. For separate workers, individual task status and retries, use
[Orchestra](ORCHESTRA.md).

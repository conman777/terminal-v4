# Feature evidence

What we know works, and how we know. Last round: 29 December 2026, on `feat/orchestra-mode` at `c9688dd3`.

- **Automated**: a test that runs without credentials and fails when the feature breaks.
- **Hands-on**: someone used the feature in the running app and checked the result against the real files or Git.
  *Stand-in* means a scripted model played the agent. *Real agent* means Codex GPT-6 Luna.
- **†**: one tester's report, not checked again by anyone else.
- **Not tested**: nobody has checked it in this round. It is not a claim that it is broken.

Update a row when you test it. Do not mark a feature as working from reading the code.

## Agents and conversations

| Feature | Automated | Hands-on | Result |
| --- | --- | --- | --- |
| Username sign-in, sign out, separate accounts | `e2e/local-testing.spec.ts` | Yes | Works |
| Chat with Codex: edits a file, survives reload | Hook and component tests | Real agent | Works |
| Chat with Claude Code | Hook and component tests | Not tested | Unknown in this round |
| Chat with V4's own agent | Rust and component tests | Stand-in | Works |
| Approve or refuse a command, answer questions, stop a reply | `AgentQuestionCard`, `DesktopConversationView.approval` | Stand-in | Works, see **Defect 11** |
| Message sent while the agent is busy | `useStructuredComposerSubmit`, `FollowupQueuePanel` | Stand-in; not tried with Claude or Codex | **Defect 5** |
| Drafts survive switching threads and reloading | `composerDraftStore.*` | Yes | Works |
| Picture attachments | `UserImage*`, `userImage*` | Only the refusal for a model without picture support | Attaching not tested |
| Voice input | `VoiceNote`, `useVoiceInput` | Only the "no key" message | Speaking not tested |

## Orchestra

| Feature | Automated | Hands-on | Result |
| --- | --- | --- | --- |
| Plan, build in separate worktrees, review, merge | `e2e/orchestra-team.spec.ts` | Real agents and stand-in | Works. The real reviewer ended "Failed" both times: it had no browser to click the button with, and said so |
| Auto repair: one retry, then asks for help | `e2e/orchestra-team.spec.ts` | Stand-in | Works |
| Revise one task, or queue a change while it works | `e2e/orchestra-team.spec.ts` | Real agents (revise) and stand-in (both) | Works, see **Defect 6** |
| Revise the whole plan ("Revise…" on the result) | None found | Not tested (the stand-in has no script for it) | Unknown |
| Remove a task or change its model before starting | `OrchestraView` | Stand-in | Works |
| Project map | `OrchestraProjectMap` | Stand-in | Works |
| Result cards: diff, counts, merge state | `OrchestraResultsWall`, `orchestraResults` | Real agents and stand-in | Codex on desktop works. **Defects 1 and 7** |
| Lead cannot start (not signed in, rejected key) | `e2e/orchestra-team.spec.ts` (expected failure) | Stand-in | **Defect 2** |
| Reviewer finds a fault with Auto repair off | `e2e/orchestra-team.spec.ts` | Stand-in | As designed, see **question 3** |

## Files and Git

| Feature | Automated | Hands-on | Result |
| --- | --- | --- | --- |
| Browse files, preview Word and Excel | `FileManager.*`, `officePreview` | Yes † | Works |
| Edit a text file, quote lines | `ProjectFilePreview` | Yes | Works from a file link in a reply. **Defect 8** |
| Diff viewer, counts match Git | `DiffPane`, `TurnChangesCard` | Real agent, compared with `git --numstat` | Works |
| Commit with your own message | `ThreadCardActions` | Yes, on desktop | Works. Phone not tested |
| Push, pull requests | `ThreadCardActions`, `PullRequestRow` | Not tested | Unknown in this round |
| New branch as an isolated task | `WorkspaceGitPanel` | Yes † | Works |
| Clone a GitHub project | `githubClone` | Yes | Works |
| Restore files and conversation | `WorkspaceRewindPanel` | Requirements only (needs an isolated task and a checkpoint) | Restoring not tested |

## Workspace

| Feature | Automated | Hands-on | Result |
| --- | --- | --- | --- |
| Rename, pin, group, Later, Done, search, reload | `ThreadsSidebar.*`, `ThreadShelf` | Desktop | Works |
| Rename and Done on a phone | `MobileDrawer.*` | Phone-sized window † | Works |
| Swipe a thread to Later | `ThreadShelf.browser`, `ThreadsSessionItem.swipe` | Not tested by hand | Automated only |
| Conversation in its own window stays in step | None found | Yes † | Works |
| Daily tasks and reusable workflows | `WorkspaceTasksPanel.*` | Stand-in: create, run now, pause, load † | Works, hard to find |
| Secrets: paste warning, vault, redaction | `DesktopStatusBar.secrets` | Fake key † | Works |
| Broadcast mode (hide titles while sharing) | `SettingsModal` | Yes † | Works |
| Preview a page, phone-size view | `PreviewPanel` | Yes † | Works |
| Screenshots | `ScreenshotGallery` | Yes † | Works |
| Terminal output, scrolling back, landscape | `TerminalChat.*`, `useTerminalScrolling` | Phone-sized window † | Works |
| Theme, text size, settings search | `ThemeContext`, `SettingsModal.*` | Yes | Works |
| Ideas | `OrchestraIdeasPanel` | Opened only | Writing an idea not tested |

## Not tested in this round

Real phones and their keyboards, Claude Code live, pairing with other machines and the relay, remote desktop, push
notifications, Telegram, passkeys, MCP servers, the Mac app, the preview proxy over a network, large projects and
sessions lasting hours.

Some browser layout tests only run with their own flag (for example `E2E_PROJECT_FILE_PREVIEW=1`), so CI skips them.

## Known defects and open questions

1. **V4's own agent keeps no record of what each turn changed.** Its Orchestra result cards say "No file changes
   recorded" for files it did write, and its chats have no change card or diff. Pinned by an expected-failure test.
2. **The Orchestra canvas hides the lead's errors.** A lead that cannot start looks like an idle thread. Pinned.
3. **Question: should a failed review look finished?** With Auto repair off, V4 does not read the reviewer's verdict, so a
   report that says "fail" still shows a green Done. That is how it is built today, and a test in
   `orchestra-team.spec.ts` expects it. Change that test if the design changes.
4. **A few Rust tests fail on some runs, cause not proven.** Two full runs each had 4 failures out of 3,165, mostly
   different tests, all about queues, schedules or worker leases. The first run's four all passed alone. One suspect:
   a program V4 starts can briefly inherit a lock file, so the schedule store and the worker lease look "busy". That was
   shown in a separate experiment, not in V4 itself. It does not explain the queue tests, whose lock is already
   released explicitly.
5. **Enter does nothing while V4's own agent is busy.** The text stays in the box with no explanation. The queue in the
   + menu does work. The code queues the message for Claude and Codex, but that was not tried in the app.
6. **After a revision, V4's instructions to the lead appear as if the user wrote them.** Pinned.
7. **On a phone, Orchestra result cards have no diff or counts**, because that layout never asks for them.
8. **The Files panel opens text files read-only**, and it covers the Start task button on the start screen at 1440 px.
   Editing is only offered when a file is opened from a link in a reply.
9. **Orchestra workers ignore the chosen reasoning level.** With a Low lead, the builders and reviewer ran at Medium.
10. **The Orchestra canvas can trail the server by up to 10 seconds**, showing "Nothing yet" on a finished task.
11. **After you refuse a command, V4's own agent is told the wrong reason**: "Unattended tasks cannot approve shell
    access." It is never told that you said no.

## Reported once, not confirmed

- Phone: the end of a task's details looked cut off by the message box. It may only need scrolling.
- Phone: tapping the Later tab timed out twice for one tester. Another tester opened it normally.

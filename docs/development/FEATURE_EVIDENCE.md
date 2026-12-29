# Feature evidence

What we know works, and how we know. Last round: 29 December 2026, on `feat/orchestra-mode`. The defects it found were
fixed the same day; the rows below say how each fix was checked.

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
| Two tabs renew the same sign-in at once | `auth.refresh.browser` | Not tested | Automated only. Fixed: the second tab could fail with "Authentication changed" |
| Chat with Codex: edits a file, survives reload | Hook and component tests | Real agent | Works |
| Chat with Claude Code | Hook and component tests | Not tested | Unknown in this round |
| Chat with V4's own agent, with a change card per turn | Rust and component tests, `e2e/orchestra-team.spec.ts` | Stand-in | Works |
| Approve or refuse a command, answer questions, stop a reply | `AgentQuestionCard`, `DesktopConversationView.approval` | Stand-in | Works. What the agent is told after a refusal: `read_only_tests` |
| Message sent while the agent is busy | `useStructuredComposerSubmit`, `FollowupQueuePanel`, `e2e/orchestra-team.spec.ts` | Stand-in; not tried with Claude or Codex | Works: it waits its turn, and says so |
| Drafts survive switching threads and reloading | `composerDraftStore.*` | Yes | Works |
| Picture attachments | `UserImage*`, `userImage*` | Only the refusal for a model without picture support | Attaching not tested |
| Voice input | `VoiceNote`, `useVoiceInput` | Only the "no key" message | Speaking not tested |

## Orchestra

| Feature | Automated | Hands-on | Result |
| --- | --- | --- | --- |
| Plan, build in separate worktrees, review, merge | `e2e/orchestra-team.spec.ts` | Real agents and stand-in | Works. The real reviewer ended "Failed" both times: it had no browser to click the button with, and said so |
| Auto repair: one retry, then asks for help | `e2e/orchestra-team.spec.ts` | Stand-in | Works |
| Revise one task, or queue a change while it works | `e2e/orchestra-team.spec.ts` | Real agents (revise) and stand-in (both) | Works |
| Revise the whole plan ("Revise…" on the result) | None found | Not tested (the stand-in has no script for it) | Unknown |
| Remove a task or change its model before starting | `OrchestraView` | Stand-in | Works |
| Project map | `OrchestraProjectMap` | Stand-in | Works |
| Result cards: diff, counts, merge state | `OrchestraResultsWall`, `orchestraResults` | Real agents (desktop) and stand-in (desktop and phone size) | Works |
| Lead cannot start (not signed in, rejected key) | `e2e/orchestra-team.spec.ts` | Stand-in | Works: the canvas shows the reason |
| Reviewer finds a fault with Auto repair off | `e2e/orchestra-team.spec.ts`, `verification_tests` | Stand-in | Works: the review shows as failed, with the problem |
| Workers use the lead's reasoning level | `orchestra/tests.rs` | Not tested with real agents since the fix | Automated only |

## Files and Git

| Feature | Automated | Hands-on | Result |
| --- | --- | --- | --- |
| Browse files, preview Word and Excel | `FileManager.*`, `officePreview` | Yes † | Works |
| Edit a text file, quote lines | `ProjectFilePreview`, `FileManager.read`, `e2e/project-file-preview.spec.ts` (needs its own folder, so CI skips it) | Yes | Works from a file link and, in a thread, from the Files panel |
| Diff viewer, counts match Git | `DiffPane`, `TurnChangesCard` | Real agent, compared with `git --numstat` | Works |
| Commit with your own message | `ThreadCardActions`, `WorkspaceGitPanel` | Yes, on desktop | Works. On a phone the button was seen in Git & worktrees, not used |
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
| Daily tasks and reusable workflows | `WorkspaceTasksPanel.*` | Stand-in: create, run now, pause, load † | Works. Also found by searching Settings |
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

## Defects found and fixed in this round

| Defect | Fix | Checked by |
| --- | --- | --- |
| V4's own agent kept no record of what each turn changed | Its turns are recorded like Claude's and Codex's | `turn_changes`, `e2e/orchestra-team.spec.ts`, by hand |
| The Orchestra canvas hid the lead's errors | They are steps on the canvas | `orchestraGraph`, `e2e/orchestra-team.spec.ts` |
| A failed review showed a green Done with Auto repair off | The reviewer always gives a verdict, and "fail" needs attention | `verification_tests`, `e2e/orchestra-team.spec.ts`, by hand |
| Some Rust tests failed on some runs, and V4 could wrongly say "busy" | See "File locks" in the [testing guide](TESTING_GUIDE.md) | `store_lock`, `vault_admission`, `rebind`, `background_actor_launch_tests`, repeated full runs |
| Enter did nothing while V4's own agent was busy | The message goes to the queue, with a notice | `useStructuredComposerSubmit`, `e2e/orchestra-team.spec.ts` |
| V4's instructions to the lead looked like the user's words | They are labelled and folded | `DesktopConversationView`, `e2e/orchestra-team.spec.ts` |
| Orchestra result cards on a phone had no diff or counts | The phone layout loads them | `e2e/orchestra-team.spec.ts` at 390 px, by hand |
| The Files panel was read-only and covered Start task at 1440 px | Edit file in a thread's project; the start screen makes room from 1100 px | `FileManager.read`, by hand at 1100 and 1440 px. Below 1100 px the panel still lies on top |
| Orchestra workers ignored the reasoning level | Workers of the same agent as the lead use its level when their model accepts it | `orchestra/tests.rs` |
| The canvas could trail the server by 10 seconds | It refreshes every 3 seconds | `useOrchestraTeam` |
| After a refusal, V4's agent was told the wrong reason | It is told that the user declined | `read_only_tests` |
| File editing, commits and daily tasks were hard to find | Edit file in Files, Commit in Git & worktrees, Tasks & schedules in Settings | Component tests, by hand |

Two reports from single testers were not defects. On a phone, the end of a task's details can be scrolled clear of the
message box. The Later tab opens; the tester's tool had tapped a button that was no longer there.

## Known limits

- A project without a first commit records no turn changes, for any agent.
- After Stop, messages that were already waiting stay paused in the queue until you resume them.

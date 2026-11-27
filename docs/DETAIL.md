![A /review run: the agent's diff and command log go to a reviewer working in a sandboxed copy of the project, and a report with a verdict, findings by severity and checked claims comes back](preview.svg)

## Use

- `/review` has an independent reviewer check the recent work.
- `/review the migration and its rollback` does the same and tells the reviewer where to look hardest.
- `/review stop` cancels a review that is running. `/review help` explains the command and shows whether a review is running.

That is all there is to it. You can run `/review` as often as you like: after a fix, after a long session, after a `/compact`. Each review sees the findings of the one before it and checks whether your agent dealt with them.

The reviewer works in the background and the conversation stays free. Its progress is under "subagents" at the top of the conversation, where you can open it and watch it work. When it is done, the report arrives in the conversation and your agent checks each finding and tells you. If your agent is in the middle of a turn, the review starts when that turn ends. One review runs per conversation at a time.

A review has no time limit. Models that think hard are slow, and a clock that stops a review at some minute throws away everything the reviewer has found. The only limit is on its work, counted in steps (see Settings), and it is a safety net against a reviewer that never finishes, not a way to make reviews short: the default is a generous 256 steps, and a thorough review of a large change can use many. The reviewer is told its budget, asked to wrap up at three quarters of it, and held to handing in its report once it is used up. `/review stop` cancels at any moment.

What is watched is silence, not duration. A reviewer that shows no sign of life for ten minutes is stopped, and the review is reported as failed, with how long it was quiet, what it was waiting for (its model, or a command or tool it was running) and the last thing it said. A sign of life is anything that shows the reviewer moving: its model sending something (text, reasoning, the start of a tool call), a step starting, a tool call starting or ending. While a command runs it is given up to ten minutes more, since a long test run says nothing for a while. A review that keeps working is never stopped by this, however long it takes. What it is for is a connection that has died for good: DSH gives up on a model request that streams nothing for five minutes and by default tries again, up to five times, which could hold a review for half an hour. `/review status` mentions the silence once it passes a minute, and when the reviewer will be stopped for it. The limit is in Settings, and 0 turns it off.

The command's row, the report and your agent's answer follow your language: the language of what you typed after `/review`, otherwise of your earlier requests, otherwise of what your agent has been saying.

## What comes back

A notice in the conversation with:

- a verdict: approved, approved with nits, changes requested, or blocked;
- findings sorted by severity (critical down to nit), each with a location, the evidence, the impact and a confidence (verified when the reviewer reproduced it, likely, suspected);
- a check of every claim your agent made, such as "all tests pass" or "fixed X": confirmed, contradicted or unverifiable;
- what the reviewer could not verify. If the sandbox did not hold completely, a warning says so.

Your agent then checks each finding itself and tells you which it accepts and which it rejects. It does not edit anything until you say so. A finding is a claim to check, not a ruling.

## What the reviewer is handed

Not a summary: your requests word for word, what your agent said when it finished, a ledger of the edits and commands it really made (with exit codes), warning signs worked out mechanically from that ledger (tests never run, "all tests pass" next to a failing run, files changed with no matching edit), the git diff with untracked files, and, when there was a review before, its findings, so a follow-up review can check whether they were addressed. Your agent's private reasoning is left out on purpose.

After a `/compact` your own messages are gone from the history: they live on only in the summary your agent's model wrote. The reviewer is given that summary and told what it is (your agent's account, not your words and not evidence) and judges the work against the files and the diff instead. With no conversation at all, uncommitted changes in a git work tree are enough to review.

## How the reviewer is held back

- It works in a private copy of the work tree under the system temp directory and can run your tests and write throwaway probes there.
- Its only shell runs inside an operating-system sandbox (bubblewrap, Landlock or Seatbelt) that confines file writes to that copy, so your project stays untouched. The sandbox is tested before every review by what really reaches the disk: a write into the project, a write into the shared temp directory, a permission change. A sandbox that lets one through, or reports only partial enforcement, gets the command filter beside it, and the report says so.
- Where no sandbox is usable, a filter on the command text holds the reviewer back alone. The report says so, and the setting `requireSandbox` turns that fallback, and the partial case, into an error.
- Commands that hand the work to another process or machine (`systemd-run`, `docker`, `ssh`, `tmux` and the like) are refused in every mode, and its shell has no session bus, runtime directory or agent socket to find.
- It gets `read`, `glob`, `grep`, its own shell and nothing else unless you list more in `extraTools`; tools that write files, run commands or start and message agents are never given, even when listed. Its session is read-only and it has no tool for messaging anyone.
- A reviewer that has finished stays in your agent's list of subagents. If anything brings it back, it gets no tools at all and says the review is over.
- The work tree is fingerprinted before and after. If it changed during the review, the report warns that findings may describe an earlier state.
- If the plugin is reloaded or turned off while a review runs, your agent is told that no report will come.

## Settings

Open this plugin in the Plugins page and press **Configure**. Four settings are there, and a change applies from the next review, with no restart:

- **Reviewer model**: the model the reviewer runs on. "Same as the conversation" (the default) uses your agent's own model and reasoning effort; or pick any model your providers offer.
- **Reasoning effort**: appears once you pick a model that offers efforts. A different model does not inherit the effort of your conversation (each model has its own scale), so choose one here or leave the model's default.
- **Step budget** (256 by default, 8 to 1000): how many steps, that is model requests, the reviewer may take. At three quarters it is asked to wrap up. Once the steps are used up every tool but its report is refused, and if three steps later there is still no report its turn is ended: what it wrote last is delivered as a partial report when it reads like one, otherwise the review is reported as failed.
- **Silence limit** (10 minutes by default; 0 turns it off, otherwise 5 to 240): how long the reviewer may show no sign of life before it is stopped (see above). Five is the lowest because DSH itself waits five minutes for a silent model request, and a shorter limit would stop reviewers that DSH would still be waiting for.

Four more are plugin config only, with no page: `maxTurns` (how many recent rounds a review looks at, default 2), `requireSandbox`, `extraTools`, and `extraInstructions` for house rules. A change to one of those restarts the plugin, which ends a review that is running.

## In the slash menu

DSH's own commands show in the `/` menu with an icon, a title in your language and the plain name in grey. A plugin's command cannot ask for that, so the plugin's browser half does it for `review`: a magnifying glass with a check mark in it, the title "Review" ("审查" in Chinese) with `review` beside it in grey, and a description in one language. The icon is drawn by the plugin, since DSH's set has a magnifier and a check but not the two together; it is drawn the way DSH draws its own and takes the colour of the text. The title works for typing, as `/压缩` does for `/compact`: `/审` finds the row, and `/审查 look hard at error handling` runs the command. Either language's title is accepted, whichever language the page is in.

It does this by wrapping two methods of DSH's slash menu, the one that lists the rows and the one that turns a typed name into a command, as the `dsh-pet` plugin does for its commands. Both look at this one command only and pass everything else through unchanged. If another DSH version builds the menu differently, the row stays as plain as it was; if only DSH's own ranking of the menu rows is missing, the row looks the same but typing the title does not find it. Either way the command and the settings page are not affected, and the browser console says why. The menu belongs to the browser half, so refresh the page after the plugin is updated.

## Limits worth knowing

- A sandbox confines file writes. It does not confine the network or other services on your machine, and the reviewer can read whatever your agent can read. The reviewer is told not to touch them, and the filter and its environment make the usual ways fail, but a determined command (a raw socket, an interpreter) is not stopped.
- Under Landlock and Seatbelt the shared temp directory is writable from inside the sandbox. The probe notices, and the filter then confines commands to the reviewer's own directory.
- The command filter reads command text only. A script, an interpreter one-liner or a subshell can write anywhere it is allowed to, so a fully enforcing sandbox is the real protection and the filter is a back-up. Set `requireSandbox` if you need the guarantee.
- The warning signs and the "tests were run" check are heuristics and can be wrong in both directions.
- A reviewer can still miss a defect or, rarely, report one that is not there. That is why your agent re-checks every finding.
- Every review makes extra model requests and sends the evidence above, the diff included, to the reviewer's model. A step is one request, however long it takes: with a slow model or a high reasoning effort, a review of a hundred steps can take half an hour or more.
- The step budget bounds the work, not its quality: a reviewer can still spend its steps in the wrong place. It is told to spend them on the files the author changed, the tests that cover them and what the author claimed, and to say what it could not check.
- The silence limit sees only what DSH shows it. A model that sends nothing for a long time before it answers looks silent for that long, so the default is generous; if yours does that, raise the limit or turn it off. A command that prints nothing is given up to ten minutes more, the longest a review command may run, and is ended by its own limit after that.
- The silence limit was tested with a fake clock, and in a real `dsh web` against a fake model that never answers, one that streams for longer than the limit, a command that is quiet for longer than it, and a command that never ends. It has not been seen stopping a real provider's hung request, and how it works with DSH's own retries was read from DSH's source, not observed.
- The command's description is registered with the host in Chinese and English side by side: the host takes it as a plain string and translates only its own commands. Other clients, and the menu row where the section above does not apply, show that text; the messages after you run it follow your language. The report arrives under the host's generic title for a message of this kind ("Execution requested"), which a plugin cannot change.
- The menu row was checked in a throwaway `dsh web` with the real DSH client, in Chinese: how the row looks, that `/审` finds it, and that `/审查 help` and `/review help` reach the host as the same command (the two records in the host's session log are identical). In English the row's text was read from the real menu, and the settings page was opened in the real Plugins page. The icon was measured in the real menu (in Chinese, in the light theme) next to the rows of DSH's own commands: the same size, the same place in the row, the same colour; and its colour stays the same when its row is selected. The dark theme and the English menu were not looked at with this icon. It relies on two methods of DSH's menu that are not a public interface, so a different DSH version may build the menu differently; the row then quietly stays plain.
- Reviewers pile up in the subagents list of a long conversation, one per review.
- Built and tested on Linux with bubblewrap and the default tool executor. Landlock's behaviour was measured with DSH's own helper. Seatbelt (macOS) was run once, on Apple silicon with DSH 0.2.2-rc.5: the probe found the reviewer's own directory writable and the shared temp directory and permission changes not governed, so the review there ran with the command filter beside the sandbox (the start notice says so). The filter refused the end-to-end test's attempts to write into the project, to change a permission and to write into the shared temp directory, and nothing was left behind; that test's assertions about a fully enforcing sandbox are written for Linux and do not hold on macOS. Windows and the optional `run_code` executor follow DSH's documentation but have not been run.

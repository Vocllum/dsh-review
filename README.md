<p align="center"><img src="icon.svg" width="96" alt=""></p>

<h1 align="center">dsh-review</h1>

<p align="center">An independent reviewer for your agent's work, one <code>/review</code> away.</p>

<p align="center">English | <a href="README.zh.md">中文</a></p>

![A /review run: the agent's diff and command log go to a reviewer working in a sandboxed copy of the project, and a report with a verdict, findings by severity and checked claims comes back](docs/preview.svg)

Type `/review` and a fresh subagent that has not seen your conversation checks your agent's recent work against the real diff and the real command log. It works in the background on a private copy of your project, and an operating-system sandbox keeps its file writes there. The report comes back into the conversation, and your agent checks each finding itself and tells you which it accepts. It edits nothing until you say so.

## Use

- `/review` checks the recent work.
- `/review the migration and its rollback` does the same and tells the reviewer where to look hardest.
- `/review stop` cancels a running review. `/review help` explains the command and says whether one is running.

Run it as often as you like: after a fix, after a long session, after a `/compact`. Each review sees the findings of the one before it and checks whether your agent dealt with them. The reviewer's progress shows under "subagents" at the top of the conversation.

![Typing /review in the composer shows the command in the slash menu](assets/slash-menu.png)

![The report arrives in the conversation, and the agent checks it finding by finding](assets/report.png)

## What comes back

- A verdict: approved, approved with nits, changes requested, or blocked.
- Findings sorted by severity, each with a location, the evidence, the impact and a confidence (verified, likely or suspected).
- A check of every claim your agent made, such as "all tests pass": confirmed, contradicted or unverifiable.
- What the reviewer could not verify, and a warning if the sandbox did not hold completely.

## How the reviewer is held back

- It works in a private copy of the work tree under the system temp directory.
- Its only shell runs inside an operating-system sandbox (bubblewrap, Landlock or Seatbelt) that confines file writes to that copy. The sandbox is tested before every review, and the report says where it falls short. Where no sandbox is usable, a filter on the command text holds the reviewer back alone, and the `requireSandbox` setting turns that fallback into an error.
- It gets `read`, `glob`, `grep` and its own shell, and nothing else unless you list more in `extraTools`.
- The sandbox limits files, not the network, and the reviewer can read whatever your agent can read.

[docs/DETAIL.md](docs/DETAIL.md) has the whole picture: what the reviewer is handed, every setting and the limits worth knowing.

## Settings

Open the plugin on the Plugins page and press **Configure**. A change applies from the next review, with no restart.

- **Reviewer model** and **Reasoning effort**: by default the reviewer uses your conversation's own model and effort.
- **Step budget**: how many steps (model requests) the reviewer may take. Default 256, from 8 to 1000.
- **Silence limit**: a reviewer that shows no sign of life for this long is stopped. Default 10 minutes, `0` turns it off. A review has no other time limit.

## Install

In DSH, open **Plugins**, choose **Add plugin**, and enter:

```
github:Vocllum/dsh-review
```

Or from a terminal:

```sh
dsh plugin --profile desktop add "github:Vocllum/dsh-review"
```

For DSH Desktop, open it once, quit it fully, run the command, then open it again. If your terminal has no `dsh`, install it from the app menu: **Manage dsh Command…**. Use `--profile web` for `dsh web`.

Requires DSH `>=0.2.2-rc.3 <0.3.0` and Node 22.19 or newer. Every review makes extra model requests and sends the evidence, the diff included, to the reviewer's model.

## Development

```sh
npm test
```

The tests live in `dev/tests`. `dev/demo/serve.mjs` starts a real `dsh web` in a throwaway home with a scripted fake model, for looking at the GUI by hand.

## License

MIT

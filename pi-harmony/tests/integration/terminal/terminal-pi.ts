import {
  terminalEvents,
  captureTool,
  registeredTool,
  type FixtureTool,
  checked,
  fixtureModel,
  terminalFixtureCall,
  toolContext,
} from "../../fixtures/pi.ts";
import { Type } from "typebox";
import assert from "node:assert/strict";
import {
  mkdirSync,
  renameSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import terminal from "../../../extensions/tools/terminal.ts";

const Output = Type.Object({ output: Type.String() });
const Session = Type.Object({
  state: Type.String(),
  session_id: Type.String(),
});
const Job = Type.Object({
  session_id: Type.String(),
  state: Type.String(),
  background_job: Type.Number(),
});
const OutputPage = Type.Object({
  session_id: Type.String(),
  output: Type.String(),
  more_output: Type.Boolean(),
});

export default function (pi: ExtensionAPI) {
  const tools = new Map<string, FixtureTool>();
  const events = terminalEvents(pi);
  const notices: unknown[] = [];
  let complete: Parameters<
    ExtensionAPI["registerCommand"]
  >[1]["getArgumentCompletions"];
  let stop:
    ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  let idle = false;

  terminal({
    ...events.api,
    appendEntry(type, data) {
      if (type === "harmony-terminal-completed") notices.push(data);
      pi.appendEntry(type, data);
    },
    registerCommand(name, command) {
      if (name === "harmony") {
        complete = command.getArgumentCompletions;
        stop = async (args, ctx) => {
          await command.handler(args, ctx);
        };
      }
      pi.registerCommand(name, command);
    },
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  });
  pi.on("session_start", async (_event, base) => {
    const ctx = toolContext(base, {
      model: fixtureModel("terminal-fixture", ["text"]),
    });
    try {
      if (process.env.HARMONY_TERMINAL_TRUSTED !== "1") {
        assert.equal(tools.size, 0);
        console.log("Base Pi → Harmony: terminal disabled by default");
        process.exit(0);
      }
      assert.deepEqual(
        [...tools.keys()],
        [
          "harmony_exec_command",
          "harmony_write_stdin",
          "harmony_terminal_status",
        ],
      );
      let approve = false;
      let stopWidget: (Component & { dispose?(): void }) | undefined;
      const stopClick = (
        widget: Component | undefined,
        x: number,
        y: number,
        type: "press" | "click",
        button: "left" | "right" = "left",
      ) =>
        widget?.handleMouse?.({
          type,
          button,
          x,
          y,
          screenX: x,
          screenY: y,
          width: 100,
          height: 3,
          shift: false,
          ctrl: false,
          alt: false,
        });
      let beforeAccept: (() => void) | undefined;
      const reviews: string[] = [];
      const toasts: string[] = [];
      const operator = {
        ...ctx,
        hasUI: true,
        isIdle: () => idle,
        ui: {
          ...ctx.ui,
          setWidget(
            _key: string,
            content: string[] | Parameters<typeof ctx.ui.setWidget>[1],
          ) {
            stopWidget?.dispose?.();
            // The non-interactive fixture needs no actual theme or render queue.
            stopWidget =
              typeof content === "function"
                ? content(
                    {} as Parameters<typeof content>[0],
                    {
                      fg: (_color: string, line: string) => line,
                    } as Parameters<typeof content>[1],
                  )
                : undefined;
          },
          notify(message: string) {
            toasts.push(message);
          },
          async select(title: string, options: string[]) {
            reviews.push(title);
            const choice = approve ? options.at(-1) : options[0];
            if (choice === "Allow exactly this action") beforeAccept?.();
            return choice;
          },
        },
      };
      const exec = (params: object, context = operator) =>
        terminalFixtureCall(
          tools,
          "harmony_exec_command",
          "test",
          params,
          context,
        );
      const input = (params: object) =>
        terminalFixtureCall(
          tools,
          "harmony_write_stdin",
          "input",
          params,
          operator,
        );
      if (process.env.HARMONY_TEST_STALE_TERMINAL === "1") {
        await assert.rejects(
          exec({ command: "printf NOT_STARTED" }),
          /matching build/,
        );
        assert.equal(reviews.length, 0);
        console.log(
          "Base Pi → Harmony: old backend refused before showing an untimed review",
        );
        process.exit(0);
      }
      await assert.rejects(
        exec({ command: "exit 1" }, { ...operator, hasUI: false }),
        /operator approval/,
      );
      await assert.rejects(
        exec({ command: "exit 1" }),
        /operator cancelled.*action was not sent/,
      );
      await assert.rejects(
        input({ sessionId: "missing" }),
        /terminal_session_not_found/,
      );
      approve = true;
      const sample = join(ctx.cwd, "terminal-approval-fixture");
      const old = sample + "-reviewed";
      mkdirSync(sample);
      try {
        beforeAccept = () => {
          renameSync(sample, old);
          mkdirSync(sample);
        };
        await assert.rejects(
          exec({
            command: "printf ok > marker",
            workdir: "terminal-approval-fixture",
          }),
          /terminal_stale_review/,
        );
        assert.equal(existsSync(join(sample, "marker")), false);
        assert.equal(existsSync(join(old, "marker")), false);
      } finally {
        beforeAccept = undefined;
        rmSync(sample, { recursive: true, force: true });
        rmSync(old, { recursive: true, force: true });
      }
      await exec({ command: "printf '%s' '\\u001b';\nprintf done" });
      const quotedReview = reviews.join("\n");
      assert.match(quotedReview, /Command \(quoted\): /);
      assert.match(quotedReview, /\\\\u001b/);
      assert.match(quotedReview, /;\\n/);
      assert.match(quotedReview, /Shell: \/bin\/bash/);
      const bash = await exec({
        command:
          "values=(one two); [[ ${values[1]} == two ]] && printf BASH_OK",
        waitMs: 300,
      });
      assert.equal(checked(Output, bash.details).output, "BASH_OK");
      const posix = await exec({
        command: "printf SH_OK",
        shell: "sh",
        waitMs: 300,
      });
      assert.equal(checked(Output, posix.details).output, "SH_OK");
      assert.match(reviews.at(-1) ?? "", /Shell: \/bin\/sh|quoted/);
      const paging = await exec({
        command: "printf '%020000d' 0",
        waitMs: 300,
      });
      const first = checked(OutputPage, paging.details);
      assert.equal(first.more_output, true);
      const beforeStatus = reviews.length;
      const status = await terminalFixtureCall(
        tools,
        "harmony_terminal_status",
        "status",
        { sessionId: first.session_id },
        operator,
      );
      assert.equal(
        checked(Session, status.details).session_id,
        first.session_id,
      );
      assert.deepEqual(Object.keys(status.details as object).sort(), [
        "exit_code",
        "session_id",
        "signal",
        "state",
      ]);
      assert.equal(reviews.length, beforeStatus);
      let length = first.output.length;
      let more: boolean = first.more_output;
      while (more) {
        const page = checked(
          OutputPage,
          (await input({ sessionId: first.session_id, waitMs: 300 })).details,
        );
        length += page.output.length;
        more = page.more_output;
      }
      assert.equal(length, 20_000);
      async function settle(snapshot: unknown, desired: string) {
        let state = checked(Session, snapshot);
        for (let i = 0; i < 12 && state.state !== desired; i++) {
          state = checked(
            Session,
            (await input({ sessionId: state.session_id, waitMs: 100 })).details,
          );
        }
        assert.equal(state.state, desired);
      }
      const timed = await exec({
        command: "sleep 20",
        timeoutMs: 150,
        waitMs: 10,
      });
      await settle(timed.details, "timed_out");
      const cancellable = await exec({ command: "sleep 20", waitMs: 10 });
      const cancelled = await input({
        sessionId: checked(Session, cancellable.details).session_id,
        action: "cancel",
        waitMs: 100,
      });
      await settle(cancelled.details, "cancelled");

      const slow = await exec({ command: "sleep 1.1", waitMs: 3500 });
      assert.equal(checked(Session, slow.details).state, "exited");
      const stoppedJob = checked(
        Job,
        (
          await exec({
            command: "sleep 30; printf NEVER",
            background: true,
          })
        ).details,
      );
      const job = checked(
        Job,
        (
          await exec({
            command:
              "while [ ! -f terminal-other-go ]; do sleep 0.02; done; printf RETAINED; exit 7",
            background: true,
            waitMs: 2000,
          })
        ).details,
      );
      assert.ok(stop);
      const commandCtx: ExtensionCommandContext = {
        ...operator,
        getSystemPromptOptions() {
          throw new Error("The stop command must not inspect the prompt.");
        },
        async waitForIdle() {
          throw new Error("The stop command must not wait for the model.");
        },
        async newSession() {
          throw new Error("Unexpected session replacement.");
        },
        async fork() {
          throw new Error("Unexpected session fork.");
        },
        async navigateTree() {
          throw new Error("Unexpected branch change.");
        },
        async switchSession() {
          throw new Error("Unexpected session switch.");
        },
        async reload() {
          throw new Error("Unexpected reload.");
        },
      };
      assert.ok(complete);
      assert.ok(
        (await complete("terminal stop "))?.some(
          (item) => item.value === `terminal stop ${stoppedJob.background_job}`,
        ),
      );
      const clickedWidget = stopWidget;
      assert.ok(clickedWidget);
      const widgetLines = clickedWidget.render(100);
      assert.deepEqual(widgetLines, [
        `[Stop #${stoppedJob.background_job}]  Harmony Terminal`,
        `[Stop #${job.background_job}]  Harmony Terminal`,
      ]);
      assert.equal(stopClick(clickedWidget, 0, 0, "press", "right"), undefined);
      assert.equal(
        stopClick(clickedWidget, 16, 0, "press"),
        undefined,
        "the label suffix is not a button",
      );
      assert.equal(stopClick(clickedWidget, 0, 0, "press")?.handled, true);
      const beforeStop = toasts.length;
      assert.equal(stopClick(clickedWidget, 0, 0, "click")?.handled, true);
      await stop(`terminal stop ${stoppedJob.background_job}`, commandCtx);
      await settle(stoppedJob, "cancelled");
      const label = `Harmony Terminal #${stoppedJob.background_job}`;
      assert.equal(
        toasts
          .slice(beforeStop)
          .filter(
            (toast) =>
              toast === `Stop requested for ${label}.` ||
              toast === `${label} is no longer running.`,
          ).length,
        1,
        "the command and mouse share one stop request",
      );
      for (
        let i = 0;
        i < 20 &&
        (await complete("terminal stop "))?.some(
          (item) => item.value === `terminal stop ${stoppedJob.background_job}`,
        );
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(
        !(await complete("terminal stop "))?.some(
          (item) => item.value === `terminal stop ${stoppedJob.background_job}`,
        ),
      );

      assert.equal(job.state, "running");
      assert.match(reviews.join("\n"), /Start in background/);
      writeFileSync(join(ctx.cwd, "terminal-other-go"), "");
      await new Promise((resolve) => setTimeout(resolve, 550));
      const completion = `Harmony Terminal #${job.background_job}: exited (code 7).`;
      assert.ok(
        !notices.includes(completion),
        "no transcript mutation during the turn",
      );
      idle = true;
      for (let i = 0; i < 30 && !notices.includes(completion); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      idle = false;
      assert.equal(notices.filter((item) => item === completion).length, 1);
      assert.equal(
        notices.filter(
          (item) =>
            item ===
            `Harmony Terminal #${stoppedJob.background_job}: cancelled.`,
        ).length,
        1,
      );
      assert.ok(
        ctx.sessionManager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "custom" &&
              entry.customType === "harmony-terminal-completed" &&
              entry.data === completion,
          ),
      );
      assert.equal(
        checked(Output, (await input({ sessionId: job.session_id })).details)
          .output,
        "RETAINED",
      );
      assert.ok(!JSON.stringify(notices).includes("RETAINED"));

      const continued = checked(
        Job,
        (
          await exec({
            command: "sleep 15",
            waitMs: 25,
            timeoutMs: 250,
          })
        ).details,
      );
      assert.equal(continued.state, "running");
      await settle(continued, "timed_out");

      const interrupted = new AbortController();
      const toastStart = toasts.length;
      const pending = registeredTool(tools, "harmony_exec_command").execute(
        "interrupted",
        {
          command: "printf started > terminal-interrupted; sleep 30",
          waitMs: 4000,
        },
        interrupted.signal,
        undefined,
        operator,
      );
      const rejected = assert.rejects(pending, { name: "AbortError" });
      for (
        let i = 0;
        i < 80 && !existsSync(join(ctx.cwd, "terminal-interrupted"));
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(existsSync(join(ctx.cwd, "terminal-interrupted")));
      interrupted.abort();
      await rejected;
      const interruptedJob = toasts
        .slice(toastStart)
        .join("\n")
        .match(/Stop: \/harmony terminal stop (\d+)/)?.[1];
      assert.ok(
        interruptedJob,
        "an interrupted wait must not orphan a running job",
      );
      await stop(`terminal stop ${interruptedJob}`, commandCtx);
      assert.match(toasts.at(-1) ?? "", /Stop requested|no longer running/);

      const modelJob = checked(
        Job,
        (
          await exec({
            command: "sleep 30",
            background: true,
          })
        ).details,
      );
      const retiredWidget = stopWidget;
      assert.ok(retiredWidget);
      retiredWidget.render(100);
      assert.equal(stopClick(retiredWidget, 0, 0, "press")?.handled, true);
      await events.changeModel(
        toolContext(base, { model: fixtureModel("another-model", ["text"]) }),
      );
      assert.equal(stopWidget, undefined);
      assert.equal(
        stopClick(retiredWidget, 0, 0, "click"),
        undefined,
        "a stale widget ignores a queued click",
      );
      idle = true;
      await new Promise((resolve) => setTimeout(resolve, 400));
      idle = false;
      assert.ok(
        !notices.some(
          (n) =>
            typeof n === "string" &&
            n.startsWith(`Harmony Terminal #${modelJob.background_job}:`),
        ),
      );

      const processResult = await exec({
        command: "IFS= read -r line; printf 'received:%s' \"$line\"; exit 7",
        tty: true,
        waitMs: 100,
      });
      const result = checked(Session, processResult.details);
      assert.equal(result.state, "running");
      const reviewCount = reviews.length;
      await input({ sessionId: result.session_id, waitMs: 0 });
      assert.equal(reviews.length, reviewCount, "polling must not prompt");
      approve = false;
      await assert.rejects(
        input({ sessionId: result.session_id, chars: "blocked\n" }),
        /declined/,
      );
      approve = true;
      const done = await input({
        sessionId: result.session_id,
        chars: "from Pi\n",
        waitMs: 500,
      });
      assert.match(JSON.stringify(done.details), /received:from Pi/);
      assert.equal(
        checked(Type.Object({ exit_code: Type.Number() }), done.details)
          .exit_code,
        7,
      );
      await assert.rejects(
        input({ sessionId: "wrong-session" }),
        /terminal_session_not_found/,
      );
      const running = await exec({ command: "echo $$; sleep 30", waitMs: 200 });
      const pid = Number(checked(Output, running.details).output.trim());
      assert.ok(pid > 1);
      await events.tree(ctx);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      await assert.rejects(
        input({
          sessionId: checked(
            Type.Object({ session_id: Type.String() }),
            running.details,
          ).session_id,
        }),
        /Pi branch/,
      );
      const original = process.env.HARMONY_BIN;
      assert.ok(original);
      const fake = join(ctx.cwd, "broken-terminal-fixture");
      writeFileSync(
        fake,
        `#!/bin/sh
IFS= read -r frame || exit 1
case "$frame" in
	*'"operation":"capabilities"'*) printf '%s\n' "$frame" | "$HARMONY_REAL_TERMINAL_FIXTURE";;
	*) printf 'fixture: not a JSONL response\n';;
esac
`,
        { mode: 0o700 },
      );
      process.env.HARMONY_BIN = fake;
      process.env.HARMONY_REAL_TERMINAL_FIXTURE = original;
      try {
        const previousReviews = reviews.length;
        await assert.rejects(
          exec({ command: "printf NOT_REPLAYED" }),
          /outcome is unknown/,
        );
        assert.equal(reviews.length, previousReviews);
        await assert.rejects(
          input({ sessionId: "disconnected" }),
          /cannot be resumed/,
        );
      } finally {
        process.env.HARMONY_BIN = original;
        delete process.env.HARMONY_REAL_TERMINAL_FIXTURE;
        rmSync(fake);
      }
      approve = false;
      await assert.rejects(
        exec({ command: "printf NOT_APPROVED" }),
        /declined/,
      );
      approve = true;
      assert.equal(
        checked(
          Output,
          (await exec({ command: "printf NEW_BRANCH", waitMs: 300 })).details,
        ).output,
        "NEW_BRANCH",
      );
      await assert.rejects(
        input({ sessionId: checked(Session, running.details).session_id }),
        /terminal_session_not_found/,
      );
      await events.shutdown(ctx);
      console.log(
        "Base Pi → Harmony: approval, PTY input, result and session cleanup OK",
      );
      process.exit(0);
    } catch (error) {
      await events.shutdown(ctx);
      console.error(error);
      process.exit(1);
    }
  });
}

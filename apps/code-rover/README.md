# Code Rover

An ENGG1001 classroom practice lab built on the JupyterLite Pyodide kernel. Students edit one Python cell, test a prediction, see the rover move and explain their reasoning. Every week is open. The app has no class roster, marks, leaderboard or live vote collection.

## Try it with a class

1. Open the week and select **Tutor** on the projector. This view always shows the starter, even if you solved the mission earlier. Ask for a show of hands for A, B or C.
2. Reveal the prediction and ask a pair to explain the result. On a hosted site, **Copy class link** shares the week without any code or scores. A localhost link works only on that computer.
3. Start the optional two-minute pair round. One student edits the program and the other traces it. Run with **Shift + Enter**, then swap roles. The timer never stops a student from working.
4. Discuss one failed check before opening the worked solution. Use **Paper** for a fresh written problem and a separate worked answer. **Download notebook** saves the current code and runnable checks for later.

For the first class, run week 1 unchanged. The rover stops at 7 metres. Ask why adding speed and time cannot give distance. Replace `+` with `*`, run again and explain why the rover reaches 12 metres. A good follow-up is to halve the speed and ask for a new travel time.

## Weekly plan

The sequence follows the proposed 2027 Semester 1 teaching weeks. Week 14 is revision. The pause for the semester break does not consume a mission.

| Week | Mission | Idea to discuss |
| --- | --- | --- |
| 1 | Reach the beacon | Arithmetic, units and evaluation order |
| 2 | Decode the battery | Keyboard input, text and integer conversion |
| 3 | Pack the solar panels | Parameters, local names, printing and returning |
| 4 | Clear the crater | Guard conditions and loop termination |
| 5 | Protect the sample log | Mutation, slicing and references |
| 6 | Filter the radio log | File-like streams, iteration and cleaning strings |
| 7 | Debug the autopilot | Dictionaries and counterexamples for suggested code |
| 8 | Unpack the telemetry | CSV data, NumPy shapes, slicing and vectorisation |
| 9 | Spot the heat spike | Boolean masks, boundaries and labelled Matplotlib plots |
| 10 | Catch the slipping wheel | Comparing model and measurement, relative error |
| 11 | Trace the acceleration | Time arrays, rates and interpretation |
| 12 | Build a rover fleet | Instance state, constructors and methods |
| 13 | Weather the dust storm | Time steps, deterministic limits and Monte Carlo trials |
| 14 | Make it back to base | Hand tracing, loop control and edge cases |

## Why these activities

The 2026 Semester 1 feedback summary highlighted the pace for beginners, passive demonstrations, unclear explanations and limited preparation for handwritten questions. Every activity starts with a small runnable error, a concept in plain language and two hints. The paper prompt uses a different example so students can practise reasoning away from the editor. The timed pair discussion and immediate checks build on the value students placed on applied classes and tutor support. These are original practice exercises and have no assessment weight.

A correct prediction earns 10 XP and a passing program earns 50 XP once each week. Wrong attempts have no cost. **Map** shows awards, rank and the paint shop. Paint unlocks after 1, 4, 8 and 14 completed missions. In week 1 the rover follows the computed distance. In other weeks its travel reflects passed checks. Checks illustrate expected behaviour and can be inspected or bypassed, so they are unsuitable for grading.

The optional microscope exercise reuses synthetic tissue spot coordinates to practise path length on a different scale. A simple CSV or TSV with numeric x and y columns also works. It accepts 2–1000 rows with a header and no quoted delimiters. It contributes no XP.

## Course website

Share [Code Rover](https://engg1001.sciget.org/) or a week link such as [week 9](https://engg1001.sciget.org/?week=9). Only the week travels with the link. Python, the notebook editor and lesson checks run in the browser. Page analytics are disabled for this classroom deployment.

The deploy/engg1001 branch publishes only this app. A push to that branch triggers the Deploy ENGG1001 workflow. It builds with WEBAPPS_BASE_PATH=/, stages the site with apps/code-rover/scripts/course-site.mjs and deploys the static files to Cloudflare. The deployment checks the course page and compares the served Python WebAssembly binary with the build. The regular catalogue build keeps its /code-rover/ path.

## Running locally

Use the Node and pnpm versions pinned by the repository. From its root run

```sh
pnpm install --frozen-lockfile
pnpm --filter code-rover dev
```

Open the printed URL under `/code-rover/`. Use `?week=9` to start with plotting. To test a production build run

```sh
pnpm --filter code-rover build
pnpm --filter code-rover preview
```

The first build downloads checksum-verified wheels into ignored build storage. The app ships the interpreter, JupyterLite kernel, IPython, NumPy and Matplotlib as local assets. Serve the built folder at `/code-rover/` via HTTP or HTTPS. Opening the HTML file directly bypasses the web server that supplies the worker modules. Give students time for the first kernel start. The optional example requires network access or a populated example cache.

The lab uses a purpose-built CodeMirror interface over JupyterLite’s browser kernel. It renders plain text and PNG plots. The Python input box supplies one line per `input()` call. Each run resets the user namespace. A worker handles execution and can be stopped from the bottom bar. The 12-second execution limit guards against accidental infinite loops. A restart discards kernel state and keeps the editor. The worker is not a security sandbox. Only run trusted code.

Weekly drafts, paper notes, XP and paint choices use this browser’s local storage. Disable saving or clear all weeks on shared machines. Input lines, imported tables, bonus edits and execution output are transient. A bonus notebook includes the numeric coordinates. Class links include only the week number.

## Maintaining a mission

The lesson records live in `src/missions.js` and `src/advanced.js`. Supply a starter, a worked solution, labelled Python checks, a prediction with reasoning, two hints, a transfer question for pairs and a paper prompt with its own solution. Keep inputs synthetic. Test both a failing starter and a passing solution in Chromium.

```sh
pnpm --filter code-rover test
pnpm --filter code-rover lint
pnpm --filter code-rover test:e2e
```

The browser suite uses Playwright Chromium and includes a network check for the pinned example.

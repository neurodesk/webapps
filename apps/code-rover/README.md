# Code Rover

An ENGG1001 classroom practice lab built on the JupyterLite Pyodide kernel. Students edit one Python cell, test a prediction, see the rover move and explain their reasoning. Every week is open. Solo practice needs no account. The course site also hosts temporary multiplayer rooms. The exercises have no assessment weight.

## Start a five-minute pair exercise

Open [Code Scramble for Week 5](https://engg1001.sciget.org/?week=5&arcade=scramble). Ask pairs to put the four lines in order and predict which list changes. Run the order, swap roles, then open [the Week 5 Bug Hunt](https://engg1001.sciget.org/?week=5&hunt=1). Use **Visualise** to compare a slice with an alias. A shared number means the two names refer to the same object.

## Run a live rally

For a large lecture, ask students to open [Code Rover](https://engg1001.sciget.org/) and run one cell before class. This spreads the initial Python download over time.

1. Open [Live](https://engg1001.sciget.org/?live=1) and choose **Create lecturer room**. Use **Save lecturer key** on a private device. Project the eight-character code or use **Copy join link**. Students choose **Join rally** to get a rover name. **Lock joining** closes admission to new seats. Existing seats can reconnect. An unused seat can be reassigned after a minute offline, so briefly unlock joining if a returning student needs a new seat.
2. Choose a week and coding time. **Open class vote** starts a new question. Each student can vote once. The projection shows participation while the **Lecturer dashboard** contains the live breakdown. Keep the dashboard closed when projecting. Python prepares in the background while the class gathers and votes. Give the class a moment to check for **Python ready** on short rounds.
3. Choose **Reveal answer and start coding**. This awards 10 points per correct prediction. Students choose **Open coding mission** to work in their notebook. They can use hints, retry, and ask for help. A passing run unlocks a numerical finish problem with a value that varies by seat. Students have three attempts to earn 50 points. Finishing early has no bonus. The rover on the leaderboard shows the class moving towards a shared goal.
4. Open **Lecturer dashboard** on a private screen. You can see who has voted, how many runs and checks each rover has completed, and who has raised a hand. Look for common missed checks before explaining the next step. The history shows aggregate results by round. **Download progress CSV** saves a snapshot locally.
5. **Finish round** freezes points. Timed rounds also finish automatically. Choose a new week and open the next vote to keep the leaderboard going. Students with the same score share a rank. **End class** and **End for everyone** close the room and remove results from the live service.

If you lose the lecturer tab, go to **Live → Resume with lecturer key** and choose the private JSON file. This transfers control to the new tab. Anyone with the file can control that room until it closes. Keep it off shared drives and remove it afterwards. Only share the join link with students.

Any visitor may host a separate practice room. The join link contains just the room code. The live service keeps a random seat key, assigned alias, votes, check results, help flags and finish outcomes for up to three hours. It receives the numerical finish answers for checking. It uses network prefixes to throttle bursts of new rooms or seats. The class sees the top ten aliases and scores, its own results and aggregate counts. It never receives another student's code or personal practice history. The class goal counts students online or participating in the current activity. A lecturer's downloaded copy is independent of the room lifetime.

Each tab keeps its seat key in session storage to resume after a reload or connection loss. Closing the tab can lose the seat. Only runs made after opening the active coding mission are shared. If disconnected, rerun when connected. Points are formative. The server controls timing, vote locks, answer validation and scores, but a student browser reports its own check results. Students can join under more than one alias. Use university assessment systems for marks.

## Think–Pair–Share and class boss battles

Before opening a vote, select either or both options under **Live**. They work with individual play, teams, weekly activities, Bug Hunts and lecturer missions.

1. With **Think–Pair–Share**, students vote independently. Choose **Start pair discussion**. Give pairs a minute to justify one answer or provide a counterexample. The public view keeps tallies and the answer hidden.
2. Choose **Open second vote**, then **Reveal both votes and start coding**. Only the second vote can earn the 10 points. The public chart compares correct predictions when at least three students voted twice. With fewer repeat voters, only the lecturer’s private history shows the comparison. The final poll includes everyone who voted the second time, even late arrivals. The coding clock starts on reveal.
3. With **Class boss battle**, everyone fights the same boss. Each rover’s first passing run removes one health point. Retries never cost points. The class wins together and can continue practising. A passing student can still answer the 50-point finish question.
4. At reveal, boss health is 60% of the online class plus any disconnected final voters, rounded up with a minimum of one. Late arrivals can help. The week sets the opponent. Dune Snapper covers Weeks 1–4, Frost Warden 5–7, Rotor Giant 8–11 and Storm Ray 12–14.

## Make a lecturer mission

Open the [mission builder](https://engg1001.sciget.org/?builder=1) or **Tutor → Lecturer mission builder**. Choose **Show private editor and answers** off the projector. Every visitor can see the demo and its answers. Change the question, numbers and answer keys before class.

1. Set a title, three-choice poll, answer and explanation. Add a goal and hint. Supply a faulty return expression for `solve(x)` and a working expression. Use numbers, x, parentheses, +, -, *, /, // and %. This template handles one numeric input and a numeric output. It builds the Python function locally.
2. Supply three distinct numeric test inputs, the expected results, and a separate whole-number finish question. The lecturer checks the poll and finish keys. All students use this same finish question for a custom mission.
3. Choose **Test and prepare in JupyterLite**. The reference expression must pass all three checks, and the starter must need a repair. The tests accept absolute errors up to 0.00000001. Choose **Try as a student** to open a separate practice cell. Return to Tutor to edit.
4. **Download mission JSON** saves a private file with the keys and solution. Importing a file fills the form without running anything. Reloading clears the form. A restored lecturer key controls an existing round. Reload the mission file for another custom round.
5. **Use in Live** selects the prepared task. Create a room or return to your room. Check the selected week and open the vote. Starting a custom round shares the task, starter expression, test data, poll key and finish key with the room service. The reference expression stays in the lecturer tab and their downloaded file. After the poll, students see the starter, hint and test cases. Students can return to their draft through Live during that round. Download the notebook to keep a copy across reloads.

## Practice arcade

- [Code Scramble](https://engg1001.sciget.org/?arcade=scramble) has 14 puzzles. Drag, tap two pieces or use the arrow keys. **Run my order** runs the pieces in JupyterLite. Any order that executes and prints the target output earns 20 XP once. The weekly notebook draft stays separate.
- [Exam simulator](https://engg1001.sciget.org/?arcade=exam) offers four topic papers and a mixed paper. Choose a time or practise untimed. Type answers or work on paper. With saving enabled, the tab stores unfinished answers and the original deadline in session storage. The clock runs in the background and across reloads. Manual hand-in asks for confirmation if answers are blank. Hand-in or expiry clears the recovery copy, freezes the work, marks typed predictions and reveals worked answers. Test typed functions one at a time after hand-in. Paper answers are self-checked. This is ungraded practice with no invigilation.
- [Rover garage](https://engg1001.sciget.org/?arcade=garage) lets students preview wheels, antennas, trails and skies. Equipping unlocked parts preserves XP. The log recognises persistence, replay, repairs, completing a written paper, voting twice and helping defeat a boss. Saving follows the browser preference in the sidebar.

## Try a crew Bug Hunt

1. In the lecturer lobby use **Show QR**. Students scan it and choose **Join rally**. The QR is generated in the lecturer’s browser and contains the same student link as **Copy join link**. Displaying it closes the private dashboard.
2. Choose **Week 5**, **Bug Hunt** and **2 crews** before opening the first vote. Pick the crew count once per room. New seats alternate between crews. A reconnect keeps the same seat. The activity and week can change every round.
3. Ask which expression makes a shallow copy. Reveal the vote and let students open **The phantom detour**. In pairs, predict which line breaks the route. Use **Visualise** to inspect the two names. The shared object number explains why changing the backup changes the original. Try a slice, then use **Run** to test the repair.
4. Invite students to open **Class pace** in the notebook or Live view. They can change their choice or tap it again to withdraw. Open the dashboard privately to read the totals. With three or more responses, you can see how many would like a slower explanation, are following along or are ready for more. Signals are held on open connections and reset on disconnect or a new round. They never appear in the roster, leaderboard or CSV. A change in totals when someone leaves a small group can reveal their choice. Explain this before inviting responses.
5. At reveal, each crew’s scoring size is fixed for that round. It counts everyone online in the crew plus any voters who left, with a minimum of one. Divide correct vote points and finish points by this size. For example, 60 and 10 points give a crew of two 35. Trying a repair cannot lower the score. Late arrivals can contribute up to the crew’s 50-point finish limit. The vote is worth up to 10 points. All crews tied for first share the win. Individual competition remains the default.

## Practise debugging

Select **Bug Hunt** beside any mission title, or choose a number in the **Map** repair bay. Each of the 14 cases has a faulty starter and two checks. Identifying the faulty line earns 10 XP. Repairing the program earns 30 XP. Each award is available once per hunt. Hunt drafts and XP are separate from the weekly mission. These awards do not affect live points.

**Visualise** runs the current Python once in the browser, using the current input. Step through the captured execution, play, pause or drag the slider. The active line is about to execute. Return and exception events show the state when the function exited or the exception occurred. Replay stops at 200 events so students can inspect a runaway loop. It shows 12 names per scope, short value previews and recent printed text. Lines beyond 1,000 are omitted from the source panel. Use standard Python in this view. Use **Run** for full execution, notebook display, plots, points and checks. Replays stay on the device, clear on edits and do not count as competition attempts. The execution time limit still applies.

## Personal practice

The **Map** suggests a next step using this browser's record. A missed prediction or two failed runs offer a guided question. After three unsuccessful runs the map can suggest an earlier prerequisite. Successful students get a harder transfer question and can choose a smaller step if they need it. All 14 weeks stay open. The 28 new questions do not change a student's XP or classroom score. Disable saving or clear solo work to remove the local history.

## Project a pair exercise without a live connection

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

Share [Code Rover](https://engg1001.sciget.org/), [week 9](https://engg1001.sciget.org/?week=9) or [the week 5 Bug Hunt](https://engg1001.sciget.org/?week=5&hunt=1). Class links include the week and optional hunt flag. Python, the notebook editor and lesson checks run in the browser. Page analytics are disabled for this classroom deployment.

The deploy/engg1001 branch publishes only this app. A push to that branch triggers the Deploy ENGG1001 workflow. It builds with WEBAPPS_BASE_PATH=/, stages the site with apps/code-rover/scripts/course-site.mjs and deploys the course assets and WebSocket service to Cloudflare. A SQLite-backed Durable Object coordinates each room. The deployment checks the course page and compares the served Python WebAssembly binary with the build. The regular catalogue build keeps its /code-rover/ path.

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

Weekly drafts, hunt drafts, paper notes, XP and paint choices use this browser’s local storage. Disable saving or clear all weeks on shared machines. Input lines, imported tables, bonus edits and execution output are transient. A bonus notebook includes the numeric coordinates. Practice links include a week number and optional hunt flag.

## Maintaining a mission

The lesson records live in `src/missions.js` and `src/advanced.js`. Supply a starter, a worked solution, labelled Python checks, a prediction with reasoning, two hints, a transfer question for pairs and a paper prompt with its own solution. Keep inputs synthetic. Test both a failing starter and a passing solution in Chromium.

```sh
pnpm --filter code-rover test
pnpm --filter code-rover lint
pnpm --filter code-rover test:e2e
```

The browser suite uses Playwright Chromium and includes a network check for the pinned example.

For local multiplayer testing, set `WEBAPPS_BASE_PATH=/` for the build only. From the repository root run the following commands. Run the two tests in another terminal once the Worker is listening.

```sh
WEBAPPS_BASE_PATH=/ pnpm --filter code-rover build
node apps/code-rover/scripts/course-site.mjs
npx --yes wrangler@3.114.17 dev --local --ip 127.0.0.1 --port 49771 --config dist-sites/engg1001.wrangler.json
node apps/code-rover/test/live.mjs
node apps/code-rover/test/crew.mjs
node apps/code-rover/test/rescue.mjs
```

The test creates a room, connects independent browsers, runs Python, recovers the lecturer seat, closes the room and checks that rejoining fails. The ordinary catalogue and offline builds link to the online classroom. Solo practice stays local.

Run `node apps/code-rover/test/local-class.mjs` to test 360 concurrent student connections on the local Worker. Add `--crews` to verify six equal crews, every scoreboard and the private pace totals. Use `--rescue` to exercise two ballots, six crews, matched results and a shared boss victory. The students share four test browsers, so this does not measure a lecture hall's wireless capacity or hundreds of Python downloads.

The dedicated deployment checks the staged Worker before publishing and repeats the browser tests in two temporary rooms on the public site. For a rollback, keep the Classroom binding and migration in the Worker configuration. Restore a previously verified compatible Worker and assets together. To return to the original solo interface, use the earlier static assets with the current Worker and configuration so existing rooms can expire. Test the staged combination locally before release. Avoid removing the Durable Object class or applying a deletion migration.

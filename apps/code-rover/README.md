# Code Rover

An ENGG1001 classroom practice lab built on the JupyterLite Pyodide kernel. Students predict an output, run Python in a cell or a connected notebook, see the result and explain their reasoning. Every week is open. Solo practice needs no account. The course site also hosts temporary multiplayer rooms. The exercises have no assessment weight.

## Start here

[engg1001.sciget.org](https://engg1001.sciget.org/) is a lecture player. A lecture is a list of blocks, and each block is a slide, a question or a Python program to edit and run.

**Students** open the site and either type the class code and press **Join**, or pick a week and read a lecture at their own pace.

* In a class the page follows the lecturer. You can look back, but not ahead. **Back to the lecturer** returns you.
* The answer and its explanation appear when the lecturer shows them. Reading alone, they appear as soon as you answer.
* **Run** or Shift+Enter runs the program on your own device. **Please explain again** and **Ask a question** reach the lecturer without your name.
* Open **Class pace** to signal **Slow down**, **Following along** or **Ready for more**. Pick another to switch, or tap the same choice to withdraw. Your choice lasts while you stay connected. In a small class the lecturer might infer your choice.
* Your place, answers and edited code stay in this browser.

**Lecturers** open [the semester table](https://engg1001.sciget.org/?lecturer).

1. **Preview** reads a lecture with your notes. It saves nothing and needs no room.
2. **Start** opens a room and the desk, which shows the current block, your notes and the next title.
3. **Invite students** shows the join link and QR code. Students can also type the class code.
4. **Open projector view** opens a second window for the screen. It shows no notes, and follows the code you edit and run on the desk.
5. Move with **Previous** and **Next** or the arrow keys. Students can change their votes until you choose **Show results** for a survey or **Show answer** for a quiz. Totals are visible to the class after you reveal them, even for one vote.
6. **End class** closes the room. A room also closes after three hours. **Resume** in the table reopens the desk in the browser that started it.

The feedback bar above the lesson shows **Explain again** and all three pace counts from the first response. The projector receives none of them. Questions appear one at a time. **Done** advances the queue. **Mute sender** dismisses that seat’s waiting questions and blocks new ones until you unmute it or end class. Other feedback still works.

The lectures are in [`src/lectures`](src/lectures), one file per week, in the format described at the top of [`validate.js`](src/lectures/validate.js). `node scripts/check-lectures.mjs` runs every program in Python.

## Practice and games

[Practice and games](https://engg1001.sciget.org/?today=home) opens on **Learn**. Choose a teaching week and start or continue the lesson. **Join class** accepts a room code for the older classroom. **Revise** starts a personalised session or resumes an unfinished practice paper. The **Activity library** keeps the projects, games and other practice available on demand.

Lecturers can bookmark [Teach](https://engg1001.sciget.org/?teach=present&week=1) or choose **More → Teach**. Pick Lecture 0 or Week 1–14 and press **Start lecture**. Use **Preview and rehearse** to practise first. **Lecturer tools** contains results, backups and manual room controls.

### Teaching from the live screen

**Invite students** opens the QR code and **Copy join link**. Keep the lecturer desk on your own device and share the separate projector window. The highlighted teaching button moves the current example forward. The step button goes straight to the next activity or closes an open check.

The feedback bar stays at the top of the lecturer desk. **Present here** puts it below the slides. It shows requests to explain again, three pace counts and **Questions**. The separate student and projector views never receive the pace totals. When sharing your whole screen, the class can see the bar too.

**Live** keeps the current teaching cue and responses next to the example on wide screens. Open **Students** for help requests, connection checks and the roster, **Reports** for completed checks and CSV export, or **Tools** for teaching aids, staff controls and recording. **Activities and room settings** opens manual activities and room controls.

### Taking part in a live class

Open **Join class** or scan the QR code. During explanations, look up at the lecturer. Your device shows the next poll, prediction or exercise when it’s time to participate. After a vote closes, check your own receipt. To read along, open **Class settings and extra activities → Show lecture slides on my device**. If you open your own practice, choose **Return to class** to rejoin the activity.

Choose one answer and look for the tick and **Vote recorded**. You can change your choice until the vote closes. For a weekly prediction, enter the output and press **Send prediction**. Edit and press **Update prediction** to replace it. Only your most recent accepted answer counts. The room keeps correctness and a temporary flag for a matching error pattern during the check. It does not save the number typed.

Tap **Please explain again** to ask for another explanation. Tap again to withdraw. The lecturer’s bar shows the number asking out of the number online and fills proportionally. It counts each connected student once during the current step. Moving through frames of one example keeps the count. Changing activities clears it.

Open **Class pace** and choose **Slow down**, **Following along** or **Ready for more**. Tap another choice to change it, or the same one to withdraw. The lecturer sees each total from the first response. A single response or a change in a small group can reveal your choice. Leaving the room or starting a new coding round clears the signal.

Use **Class questions → Send to lecturer** to ask a question. On the lecturer’s private screen, new questions pop up automatically when the separate projector is connected. While presenting in the same tab, a highlighted **Questions** button shows how many are waiting. Stop sharing that tab before opening it. You can opt into automatic popups there too. The separate projector receives only published questions.

Choose **Publish** to share a question or **Dismiss** to close it privately. **Mute sender** removes that sender’s pending and published questions and blocks further questions from their current room seat, including after a reconnect. Votes and requests for another explanation still work. **Unmute** lets the sender use any questions remaining in their three-question allowance. Removed questions stay removed. The room keeps no permanent block list.

**Close check and show results** reveals the expected output and number correct. Advance again for the next activity. Any class size can see a live result. In a one-student test this necessarily reveals the answer or correctness. Saved group reports, matched comparisons and the Python error breakdown still have their own minimum group sizes.

### Lecture 0 · Why learn to program when AI can write code?

In **More → Teach**, choose **Lecture 0** in **Lecture**. [Preview or rehearse Lecture 0](https://engg1001.sciget.org/?teach=rehearse&week=0) without changing a weekly plan. Preview is local. **Start rehearsal** lets you practise with other devices. For a supervised class, [present Lecture 0](https://engg1001.sciget.org/?teach=present&week=0) and select **Start Lecture 0**.

The 50-minute introduction needs no AI account or prior programming. Pairs work out a rover trip by hand, predict the output of a plausible AI draft, repair its unit error and design a test that would catch it. Compare the two programs at zero and half a minute. Ask which test distinguishes the programs and why. Finish with the course roadmap, a platform tour and the real Week 1 **Reach the beacon** starter.

Three optional surveys ask about prior programming, Python and debugging. A fourth poll asks for a prediction. Students can skip a poll or tap an option and wait for **Vote recorded**. A tick and the option letter confirm the choice. Tap a different answer to change it before closure. The room keeps the latest choice with the temporary seat for that poll and its result, including on reconnection. **Close poll** shows totals, even for one vote. A single vote or unanimous result can identify a choice. **Next slide** moves on. Previous stops at a survey. These polls award no marks and add no semester or revision entries.

**Preview and rehearse → Private teaching guide** shows timings and prompts in the app. After the prediction, students can edit and run the draft in the room, test the repair and compare the two programs. Each device runs its own code. The projector follows the lecturer and never receives edits or output.

Students can [work through Lecture 0 independently](https://engg1001.sciget.org/?today=welcome) from **Learn → Week 1 → Lesson materials → Lecture 0**. Choose **Next** to move through the same examples and **Start Week 1** to try the beacon mission. Practice choices stay in this view and do not count as class votes. No installation or separate teaching files are needed.

### Presenting slides

**Present in this tab** is selected by default on phones and touch devices. Leave it selected to present on one screen. Clear it to open a separate projector window and keep the lecturer desk on your laptop. Start sharing once the slides appear. Stop sharing before selecting **Back to private desk**.

* Tap **Next →**, swipe left across a slide or press **→**. Use **← Previous**, swipe right or press **←** to go back within the example. The class follows each confirmed change. Vertical swipes scroll.
* **Next activity →** moves into the next part of the lecture. **Close check →** finishes collecting responses. **End demo →** closes the demonstration. A live check stays closed when you move on. Use **Preview and rehearse** to step back and forth across the whole plan without a room.
* Under **Display options**, **Hide QR code** gives the lesson more space. The room number stays visible. Choose **Show QR code** to bring it back. **Full screen** and **Exit full screen** work independently on supported browsers. Use browser zoom to resize the display. Stop sharing before returning to the private desk.

The paired presenter sends the lecturer tab a direction, the time of the request and a single-use reference to the current frame. The lecturer tab rejects stale requests and runs the same controls as the desk. Student links and independent projector links cannot advance the class.

All 14 weeks use the same 50-minute sequence by default.

| Time | Phase | Class activity |
| --- | --- | --- |
| 0–8 min | Explain | Work through the first illustrated example. |
| 8–13 min | Predict | Each student predicts the output before seeing the result. |
| 13–25 min | Demonstrate | Run Python live, change an input and invite students to try their own copy. |
| 25–42 min | Practise | Discuss the prediction and solve the second example in pairs, on paper or in Python. |
| 42–50 min | Check understanding | Collect three short answers and close the exit ticket. |

The clock is a guide. You advance each step. To include a game, open **Lecturer tools → Other activities and teaching guides → Preview another activity → Lecture with a game**. **Back to weekly lecture** restores the standard sequence. Neither action changes saved material.

## Code Rover 20.0 · Illustrated lectures

All 14 weeks include two worked examples. Open [Week 8](https://engg1001.sciget.org/?teach=present&week=8) and expand **Preview and rehearse** to try one without opening a room.

1. Ask the class to predict the output. **Trace the example** highlights the relevant part of the diagram. **Reveal result** shows the output and reasoning. **Change one thing** highlights the edited line so students can make a fresh prediction. **Reveal comparison** explains the difference. **Previous frame** goes back.
2. In a room, share only the slides. Choose **Hide QR code** under **Display options** to make room for the diagram and code. Use the arrows on the presentation or the named frame controls on the private desk. Moving between frames keeps the activity and its timer in place. **Next activity** takes the class to the first check.
3. On the tablet remote, **Next example frame** steps through the illustration. The remote offers the next planned activity after the last frame. To skip ahead, use the lecturer screen.
4. In **Code along**, expand **Try another input** to load either version of a worked example. Try it locally, then choose **Publish now** when you want students to see it. Loading a version turns off publishing while typing.
5. **Worked example** starts by tracing the first check. Choose **Open second example** for a new application. Collect the exit ticket after pair practice. The optional game sequence inserts a challenge, a second check and handwritten practice before the ticket. The **Lecturer notes · private** sections in the preview and private desk include questions, teaching suggestions and answers.

Expand **Teaching materials · standard lecture → Private teaching guide** to read the timed prompts in Teach. Students can run both examples under **Learn → Lesson materials → Illustrated examples**. **Optional copies** holds the worksheet, student notebook and a copy of the private guide.

Students can revisit both examples in [Interactive slides · Week 8](https://engg1001.sciget.org/?today=slides&week=8) under **Illustrated examples · predict, trace and run**. They choose when to run the code. For offline practice, save the practice site on the device while online. Joining and controlling a room needs a connection.

**Supervised, ungraded pilot. Venue rehearsal pending.** In [Rehearse](https://engg1001.sciget.org/?teach=rehearse&week=8), select the standard lecture and **Start rehearsal**. Check the selected sensor column, changed line and second example from the back row and on a phone that joins midway. Also complete the Week 8 venue exercise below with 20–30 volunteers before full lectures. End active rooms and export backups before switching releases. Reopen online for classroom edition `course-25`. Existing progress and semester formats are unchanged.

## Lecture controls and earlier plans

The same Teach screen handles all 15 lectures. Earlier preparation links open the standard lecture for the selected week. There is no slide editor.

1. [Start a lecture](https://engg1001.sciget.org/?teach=present&week=8). Choose the screen you want to share and click **Start lecture**. Students scan the QR code or enter the room code under **Join class**.
2. To present an earlier saved plan, choose **Lecturer tools → Preview saved lecture**. Review it before starting. Incomplete plans remain in your semester backup. The standard lecture is always available.
3. [Rehearse](https://engg1001.sciget.org/?teach=rehearse&week=8). **Simulate 30 students** runs locally with synthetic answers and a temporary drop in attendance. **Start rehearsal** lets volunteers try your selected sequence with a projector. Rehearsal rooms stay out of semester results and automatic after-class schedules. Voluntary student practice and exports can still remain on a device.
4. [Review a lecture](https://engg1001.sciget.org/?teach=review&week=8). Select a class on the lecturer’s device. Each completed check needs at least three replies. The latest attempt at each task appears once per class, with the lowest proportion correct first. Download private notes, or expand **Follow-up tutorial and revision** for student sheets and a separate lecturer guide. **Semester analytics and backup** holds the full history and backup tools.

The optional Week 8 game sequence starts with an illustration and a prediction about NumPy arrays. Demonstrate the slice in **Code along**, explain the result, then let the class tackle **Flood response**. Follow the game with another prediction, a handwritten challenge and an exit ticket. Close each game stage yourself. Close the last slide before downloading in-room notes.

For a standalone room or the tutor desk, choose **More → Teach → Lecturer tools → Create or manage a class**. The mission builder under **Teaching resources and mission builder** is for separate Python challenges. Student progress and semester backups use the same formats.

**Supervised, ungraded pilot. Venue rehearsal pending.** Before a large lecture, use **Lecturer tools → Week 8 · venue rehearsal** with 20–30 volunteers on the venue network. Verify the back-row view, cold Python and NumPy startup, a phone and keyboard join, reconnects and the paper fallback. A local simulation cannot establish venue readiness.

## Code Rover 18.0 · A simpler start

**Supervised, ungraded pilot. Venue rehearsal pending.** For the Week 8 rehearsal, invite 20–30 people using their own devices. Give a new student the [course link](https://engg1001.sciget.org/) without instructions. Time their first prediction and ask them to change the code, explain the output and find the next lesson. Aim for the first response within 30 seconds. Check the back row, cold Python and NumPy downloads, reconnection and the paper alternative before a full lecture.

- **Learn** opens the lesson for the selected week. Predict a result, edit the cell and run it. Choose **Show hint** for a written clue. Successful runs explain why the code works and offer the next lesson. **Lesson materials** includes the textbook, examples and **Study mode**, which hides the Mars panorama and rewards for this tab.
- **Activity library** lets you search all activities. **More → Games library** opens the campus, rover races, simulations and arcade. **Revise** offers personalised revision, classroom follow-up, mistakes and practice papers.
- **Join class** accepts the lecturer’s code or returns to the active room. Existing invitations and direct activity links still work. Earlier references to Home or Today mean Learn. Earlier references to Live mean the live classroom.
- **More → Tools** opens weekly shortcuts, optional file imports, device storage and offline preparation. The catalogue also shows the example picker by default. In the editor, expand **Debug, reset or download** for a line-by-line replay or a notebook export.

An unfinished paper, due review or recent activity can appear below the main lesson button. A device bookmark remembers the activity, week and optional project index. Turning off saving, clearing solo work or replacing progress clears it. Drafts stay in the existing journal.

## Code Rover 17.0 · Simulation studio

**Supervised, ungraded pilot. Venue rehearsal pending.** Run the Week 8 rehearsal with 20–30 people on the venue network before using this edition in a large lecture. Keep the lectern screen private. Use the separate projector window and check the back row, phones, keyboard, Python downloads, voting across a disconnect, paper recovery and both controller replays.

### Run an engineering simulation

Open [Simulation studio](https://engg1001.sciget.org/?today=simulator&week=8) or use **Live → City systems** or **Rover GP**. Choose a model, round and set of conditions in the studio. Run the starter, keep it as A, then edit the controller or load the worked version and test B. Compare the first changed decision and the first change in service or distance. Replay controls, text commentary and blank worksheets work without animation. In this view comparison drafts last until you leave. In the live room send one decision table per stage. The server recomputes a score from the integers and cannot establish how they were produced. Only the student sees their source and personal replay.

* **City systems** simulates eight hours. The battery starts at 2 and stores at most 6. Solar generation plus twice the fuel setting supplies pumps, trains and emergency teams in that order. A water shortfall constrains trains and a trip shortfall constrains rescue. Waiting calls carry forward with oldest first. Points start at the rounded on-time percentage. Deduct a point per three fuel units rounded up, and a point per surplus pump, surplus train and unit of overflow. Aim for 80.
* **Rover GP** uses 12 turns, or 24 for the final. Each turn lasts one second. The limit starts at five metres per second and loses one for each uphill, bend and weather penalty. Speed, uphill and attack consume charge. Pit instead of moving to refill to 76. Skids consume energy. Passing the pace rover requires an attack. The target is 80% of the ideal distance. The final camera compares distances, with a separate table for championship scores.
* **Class results** sum each crew’s rounded mean points for each of three rounds. Ties share a place. If any crew has fewer than three entries in any round, the activity finishes as practice without a ranked final. Shared replays show mean progress. Lecturer camera and replay steps synchronise to the projector. Students retain private controls. The 50-minute plans introduce the city in Weeks 7 and 11 and racing in Weeks 6 and 13.

### Pause and teach

In the presenter controls select **Ask for a prediction**. Choose a step from the active simulation or use a stock change with two whole numbers from another activity. **Pause and predict** freezes the room. **Close predictions** shows the distribution even for one vote. Students can change their vote until you close it. A common incorrect rule needs three matching responses. Run the corrected example in the lecturer browser, explain the difference and resume. Students can change their own drafts before submitting. The server accepts only the checked numeric output of a fixed template. The lecturer can resume without a demonstration. Open polls are discarded on resume.

The optional 7- and 28-day check-ins collect self-reports of first attempts. Skip if no result is available. Only the response totals and a per-seat acknowledgement are needed. The lecturer’s semester record keeps up to 42 closed polls per room. **Semester predictions and delayed practice** prepares an unpaired group report, a student tutorial and a separate guide. Different groups can respond each time. Participation and unanimous results can identify individual answers in small groups. The simulated rehearsal is excluded from semester records. Never infer a grade or a learning gain from these counts.

### Private practice and recovery

Pip compares observable calculations and links an available value change to the local trace. Unavailable optional values do not count as incorrect. Steps are recorded, capped at 200 events and may omit the exact cause. Handwritten papers avoid recently scheduled variants where possible. Self-mark four criteria per topic, then print fresh questions for up to three weak topics. Repeated misses in both delayed windows appear in the revision calendar. Missing attempts remain unobserved.

Save offline practice before class. Completed packs serve verified Python runtime files locally. A transient pre-execution download failure during preparation can retry once on a normal link. The shell still checks the network first. A live room needs a connection. During a simulator disconnect use the blank forecast worksheet outside the paused controls, keep the tab open and check the receipt on return. Never use the practice pack as a backup of student work.

Export both backups before changing versions. End rooms, reopen online and use edition 17 on all devices. Progress remains v24. Semester 24 reads the previous semester key without overwriting it on normal upgrade. An older edition cannot import the new semester export. Keep both backups for rollback.

## Code Rover 16.0 · The changing city

**Supervised, ungraded pilot. Venue rehearsal pending.** Use the separate Week 8 rehearsal room with 20–30 people on campus before using this edition in a large lecture. Verify a cold phone start, the back row, reconnection, keyboard and touch controls and paper fallback.

### Give a 50-minute lecture

To run this older game sequence, open **More → Teach**, choose a week, select **Lecturer tools → Other activities and teaching guides → Preview another activity → Lecture with a game** and press **Start lecture**. The lecturer controls every transition. The private clock suggests 4 minutes for the brief, 4 for a prediction, 7 for an editable Python demo, 4 for explanation, 15 for a three-stage challenge and replay, 5 for a retry, 6 for paper and 5 for the exit ticket. This leaves your saved plan intact. Run another example locally and publish it explicitly when ready. Student edits stay on their own devices.

Project the separate display and keep the lecturer tab private. **Completed checks** shows results and creates downloadable teaching notes from closed tasks with at least three responses. The first check and retry each have one possible wrong answer pattern. A match is a prompt to discuss a rule, never a diagnosis. Only the lecturer sees a pattern, after closure and at least three matching responses. The room retains up to 28 such counts without individual guesses. Small and unanimous groups may still be identifiable. Close the exit slide and save notes before ending the room.

### Change the outcome

- **Cascading emergency** carries power and service faults between shifts. The forecast shows the solar adjustment for each hour. The Week 14 finale compares food stocks with the population and describes any temporary infrastructure. At the end, expand **Rewind a shift**, choose an hour and a desk, change the Python and run. The earlier hours stay fixed. Other desks use reference controllers, so the new result can differ for more than one reason. This local experiment leaves the original scores and settlement untouched.
- **Autonomous rover league** accepts one controller per seat per heat. Students may also offer four different obstacles with their first heat submission. The lecturer can inspect the first twelve distinct proposals in the private desk and select one before closing that heat. The standard course is the default. The chosen obstacles appear every fourth second, rotating on later laps. No names, free text or Python travel with a design. Each lap includes all twelve sensor combinations. The first two heats last 16 sectors each. The final spans three laps and 48 sectors. Exceeding the limit stops motion and costs the following second in the final. Each heat still contributes up to 100 points. Compare two crews, inspect overtakes and change the replay camera. The existing three-per-crew minimum and tutorial championship rules apply.

### Practise and recover

- After a failed mission, **Find the first difference** reruns the draft locally against ordered sample values. Pip can trace the first mismatching test and offer a smaller problem on that concept. Cues fade with success. A checkpoint identifies an observable difference and cannot establish which line caused it.
- **Full semester exam** covers all 14 topics with 5 minutes of reading, 150 minutes of writing and 56 self-marked points. Review the partial-credit guidance and open the revision calendar. A fully marked handwritten topic schedules new predictions for days 7–27 and day 28 onwards. You can also schedule a topic in **Trace practice**. Only the first attempt in each window counts. A maximum of six dated sets per topic is kept locally. Self-marks and guided work stay separate from independent practice.
- Before joining, expand **Prepare Python before class** to load Python and, optionally, NumPy or plotting tools on Wi-Fi. Join from the same tab while loading. Low bandwidth keeps automatic downloads off. If the connection drops, leave the tab open. Pending answers get a shorter staggered delay than idle seats when connectivity returns. After repeated failures, use **Retry connection now**. Confirm any optional course offer again if it has no receipt.
- Export progress and semester backups before switching versions. Reopen the site online. Progress v24 preserves v23 on a normal upgrade and can read older exports. Keep the old export for rollback. An older build cannot show the new delayed results. The semester format stays at 23. Lesson notes and proposals are separate from semester storage.

## Code Rover 15.0 · Living on Mars

**Supervised, ungraded pilot. Venue rehearsal pending.** The lecturer carries class results between rooms on the same device or in a semester backup. Run a separate rehearsal with 20–30 people in the Week 8 venue before use at lecture scale.

### A week on Mars

Use **Mars · cascading emergency**. Each fully functioning hour grows two rations. The settlement starts with 24 people and 30 rations. After three six-hour shifts, each resident uses one ration. Store up to 72. At least 15 healthy hours and six remaining rations attract four settlers, up to 60. Each missing ration moves one resident to orbit, with 12 staff remaining. The next week's opening reserve is three below six rations, six at 36 or more, otherwise four. Watch the freight train advance during hours with power and clear transit. Explore other outcomes with the food supply slider.

Each desk needs three submissions in every shift to record a harvest. The lecturer retains the best eligible result per teaching week. Missing weeks consume nothing. The model recalculates in teaching order. A lower score in a replay cannot erase an earlier best. This is a simplified exercise in feedback, resource limits and recovery.

### Compare two rovers

Select **Autonomous rover league** in Classroom campaign. Choose a tutorial in the manual launch controls to enter the optional inter-tutorial competition. The default and planned launches keep crew results only. Check the tutorial before confirming the last heat. Reopen the race with the correct group if the number is wrong. Students will need to resubmit. Each tutorial gets the rounded mean of four crew totals. Keep its best result per week and apply the same qualifying and final rules as for the crews. Merge tutorial files between rooms. Format 4 includes the weekly service hours and tutorial scores and accepts formats 1–3.

Choose two crews in the settled race replay. Jump to the next overtake or the largest change in their gap. The separate projector follows the lecturer's final race controls. The commentary compares rounded mean distances. Private tests compare the student's last two runs or their current run and the ideal path.

### Teach and revise

- Open **Live → Lecturer desk → Presenter controls** for pacing, the current rule and two demo choices. The private explanation stays on the desk. A demo shares code only after the lecturer clicks. **Follow-up tutorial and revision** selects up to three topics from this class, with three or more replies to a closed task. The pair tutorial and individual revision download separately from the lecturer guide. The latest saved class is also available in Tutor.
- Open **Trace practice → Practise by topic**. Local error categories, missed predictions, due dates and self-marks determine up to three topics. Predict an output, animate variable changes and try another input. These guided retries do not earn independent passes.
- Open **Personalised practice paper** in Today and select **Start reading time**. Allow five minutes to read, followed by 60–180 minutes on paper. Reloading in the same tab preserves the deadline and the questions. After hand-in, use the criteria and two worked approaches. Only fully marked topics enter the handwritten history. **My independent record → Semester record** separates first predictions, guided retries and the latest six handwritten self-marks per topic. The timers and self-marks are unofficial.
- **Load Python now** prepares the interpreter on demand without running a draft. If preparation stalls, the message identifies the last startup phase. A real change of phase can extend the 90-second startup allowance up to 120 seconds. A timeout never replays a cell automatically. The private pilot report separates seat assignment to the first browser readiness message from preparation and time away. These timings exclude the time before the server accepts a socket and need three samples each.

## Classroom guide

### Run a class

Open **Live → Lecturer desk → Presenter controls → Misconception map**. Each week shows the weakest completed task in the latest class with eligible evidence. A repeated task replaces its earlier result for this comparison. A dash means insufficient evidence. First checks, second checks and exit tickets enter the record on transition, with at least three replies. An exit hit requires all three predictions. Groups can change, and unanimous results can identify responses in a small class.

Select a week to see its rule, Python example and private explanation. **Teach this example** shares the code. **Run a diagnostic instead** opens a new question. The lecturer chooses when to launch and the scheduled next step stays in place. Pacing suggestions consider service problems and responses relative to current attendance. Nothing advances on a timer. Use browser zoom in the separate projector window to make text readable from the back row.

### Restore Mars and race

- Run **Mars · cascading emergency** to link power, water, transit and radio over three shifts. Prior weeks can reduce the impact of an eclipse, surge and radio failure from three units to one. Protection requires a level-three battery, a completed viaduct and a battery of at least level two respectively. Each weekly viaduct needs that week's link from all four cities. Merge the tutorial files in Tutor between classes. The Week 14 finale counts built services and temporary replacements separately.
- In **Autonomous rover league**, students test a Python controller against 12 sensor combinations and compare private trials. The server scores two 16-second heats and a 48-second final. The chart compares two crew means, with distance rounded to tenths of a metre and speed estimated from successive readings. Select a replay second or use Play. Fewer than three submissions from any crew in any heat turns that race into practice with no standings.
- Each crew keeps its best total out of 300 for each week. Qualification is the sum of its best three totals in Weeks 1–13 divided by three and rounded, with missing scores worth zero. Add twice its best Week 14 total for a maximum of 900. Ties share a place. Crews follow seat assignments in each room. Semester totals describe crews across sessions. Individual membership varies.
- Tutor keeps the class city, battery levels and weekly scores in the lecturer's browser. Tutorial exchange format 3 combines published construction, city links and weekly scores by union or maximum. Earlier format 1 and 2 files still import. No source code or individual lap is included. Access to a file allows editing, so use the competition only for practice. Rooms still expire after three hours.

### Practise privately

Search by activity name on **Today** or open **My paper and workbook**. Select up to 14 topics through the chosen teaching week. Papers favour uncorrected mistakes, missed controller rules, earlier self-marks below 3/4 and overdue review. A new question uses the saved error category or practice variant. The printable copy omits personal history and hints. The separate guide has a worked solution and marking criteria. Mark only attempted topics. Each full result removes one cue level, and a score below three restores guidance. Practice is self-reported.

For an incorrect mission, select **Explain this run step by step**. For a Python exception use **Explain my mistake → Replay my code**. This reruns the current cell locally on request. Step between recorded changes or jump to the first output or exception. Line events precede execution. Exceptions may be handled, and a failed check cannot identify the cause by itself. The replay retains at most 200 events.

### Pilot and recovery

**Venue rehearsal pending.** Use a separate Week 8 rehearsal room with 20–30 volunteers. The 50-minute script covers 12 essential observations. Leave the other 15 for follow-up sessions. Check the physical projector, screen reader, back row, touch input, campus Wi-Fi, cold phone NumPy, reconnects and paper fallback. Use **Close slide** on the exit ticket before downloading the pilot record and private improvement report. Ending the room also saves the last eligible check to the lecturer’s semester record when connected. A simulated room cannot establish venue readiness.

The private desk displays median and 90th percentile timings when at least three current student connections have a sample. Startup measures a waiting-to-ready transition. Time away measures a detected disconnect through rejoining. Both include network delay, omit unobserved transitions and can change as devices leave. Pending submissions and staff reconnect promptly on network return. Other devices spread their retries. Keep the class open long enough to check receipts.

Export both backups before upgrading or rolling back. End active rooms and reopen the course online after a release. Classroom edition 15 uses semester key 23 and preserves 22 on normal upgrade. The earlier app cannot read the new export. Returning from a rollback merges compatible edits. Student progress stays on version 23 because the new study tools use the existing fields. No Blackboard connection is required.

## Code Rover 13.0 · Connected classroom

### Teach a week

Open **Teach → Lecturer tools → Other activities and teaching guides**, choose the week and select **Preview another activity → Timed challenges**. Start the activity. The projector opens alongside the private lecturer room. Each plan includes an objective, a first prediction, a demonstration, a live challenge, discussion, a second check, writing time and an exit ticket. The clock estimates time per stage, freezes during a pause or disconnect and can be extended. It never advances the activity. The same tab can restore its cue on reload. Use **Next activity** or the remote when students are ready.

Open the lecturer desk to compare attendance, Python readiness and participation. Advice uses completed checks with at least three responses. A help alert takes priority. The lecturer receives a fast first-submission update for crew games. Standard totals update in batches. Keep the desk on the private screen and project the display window. A unanimous small group can reveal individual answers.

For the Week 8 pilot, download the 50-minute script and select **Rehearse Week 8 in a separate room**. This creates a real room with a projector and an explicit rehearsal label. It skips the lecturer semester record and the student’s automatic after-class schedule. Student practice and voluntary exports can still persist on their own devices. Use separate browser profiles, exercise the shared campus connection, check both display modes from the back row, reconnect mid-game and test paper recovery. Export the observations before closing. Test rollback only with disposable copies of the two backups. Keep student names out of pilot notes.

### Explore and restore the settlement

- **Mars · cascading emergency** runs three six-hour shifts. Power, water, transit and radio desks submit six numeric controls each. Errors can interrupt the next service and feed back into power. The reserve and faults carry forward. A cold restart adds one reserve unit so correct controls can restore service even after an outage. The network rules panel shows the units, limits and order of updates. Each desk with fewer than three entries uses a backup. Construction needs three entries at every desk, at least half fully correct overall and a restored network.
- **Autonomous rover league** runs three 16-second heats. A Python function selects speeds for 12 combinations of slope, load and dust. The server scores one bounded decision table per student and heat. Exceeding the safe limit stops movement for that second. Each crew earns its mean percentage of ideal distance per heat, rounded to whole points. Ties share a place. If any crew has fewer than three entries, the competition switches to unranked practice.
- Drag the 3D map or use the orbit, zoom and direction controls. Arrow keys move between plots. The slider and text log replay settled hours or mean crew distances. The lecturer carries the best building at each of 35 sites and battery level for each of 14 weeks in the semester file. Snapshot links contain buildings only. Rooms expire after three hours. Students can keep a local map without changing their solo settlement.

### Practise and review

- After a private trial, scrub to the first different control or replay each decision. **Revise → After class** offers fresh inputs for missed control rules and engineering applications. Up to eight missed rules per week stay on this device. The first prediction in days 7–27 and the first on or after day 28 are recorded separately. Unattempted checks stay unobserved. Device dates, clearing and imports affect this personal record.
- In the misconception notebook, generate a handwritten mock. Choose the topics you actually attempted before saving self-marks. Full marks remove one level of help on the next paper. Fewer than three marks restore guidance. These self-marks never earn independent credit. In **My portfolio**, select projects, demonstrations or weekly drafts, review the preview and download the unexecuted notebook. No mock responses or execution output are added.
- In **Teach → Lecturer tools → Results and backup → Semester analytics and backup → Initial, follow-up and delayed recall**, choose a week to download a practice sheet and a separate teaching key. The sheet prioritises the latest eligible checks below 70%. The semester report separates days 7–27 and 28+ from the first eligible initial check. Repeated difficulty describes group responses and cannot identify an individual misconception. The optional **Two explanations** activity needs lecturer confirmation and student opt-in. The report includes both approaches only with at least five completed pairs per approach. Differing groups, drop-out and repeat attendance limit comparisons. These observations cannot establish teaching effects.

### The living engineering classroom

**Venue rehearsal pending.** Use this release for supervised, ungraded practice. Check Week 8 on the lecture Wi-Fi with 20–30 people before a large lecture. Include a cold NumPy start on a low-end phone, projector legibility for both replays, keyboard access, a mid-shift disconnect and the paper fallback. The rehearsal below simulates a class and cannot verify a venue.

### Try the network lesson

1. Choose Week 8 and open **Lecturer tools → Other activities and teaching guides → Preview another activity → Network**. Under **Simulate a class**, choose attendance and connection settings and select **Rehearse the whole lecture**. The simulation uses saved Mars upgrades and creates no room or learning records.
2. In **Live**, choose **Flood response**, **Smart city** or **Mars civilisation**. Four desks control pumps, electricity, transport and emergency barriers. Students test eight hourly levels in Python. The first weeks also allow direct numerical plans. NumPy starters from Week 8 use columns for water, generation and arrivals. A total absolute level error of five or less meets the personal target. No score proves who wrote the code.
3. Negotiate trades aloud. Each student submits eight levels, a signed permit quantity and a limit price. Each desk averages levels and signed quantities, rounding exact halves away from zero. A trade needs three proposals on the winning side. The lowest buy limit or highest sell limit on that side protects everyone who supported it. Bids meet the lowest compatible ask at the asking price, with rotating desk priority for ties. Permits last one shift. Credits, stored charge, water and the queue carry to the next shift. A desk with fewer than three replies uses a stock controller and makes no trade.
4. Choose a disruption before closing each shift. Storms, pump failures, power loss and shortages affect the joint outcome. Sensor drift changes the reading only. The model accounts for barriers and pumps before allocating remaining power to transport. A reliable hour ends with at most 8 mm of water and 12 vehicles waiting. **Rewind** changes one control setting with the same weather, trades and starting state. Use the table or play both futures. On the final replay the lecturer’s changes also reach the same-browser projector. Experiments leave results intact.
5. On Mars a shift needs six reliable hours and all four desks staffed to earn an upgrade. The lecturer’s semester file carries each week’s best count forward. Every three upgrades add 1 kWh of storage and starting charge on the next launch. The live service does not keep a permanent settlement.
6. **Student challenge · design a storm** accepts an optional scenario number with consent. Students combine timing, disruption and extra traffic. The lecturer can approve up to four for the ballot or use two stock scenarios. With a tie the first tied option wins. Fewer than three votes selects the first option. No free text, names, code or individual orders appear in a replay. Approved scenarios and settled desk averages are public to the room. Identical choices and small groups can reveal an individual’s contribution.

### Practice and teaching follow-up

- [Engineering field labs](https://engg1001.sciget.org/?today=fieldwork&week=8) include **Test my code** for all 14 weeks. Write assertions that pass the reference and expose three faulty implementations. When lab outputs diverge, inspect the first difference and step through a recorded Python run. The trace looks for a corresponding list write within 200 events. It cannot identify every cause. Passing a lab maps the peak magnitude in each three-record block to eight relative levels for a solo comparison or optional live trial. These are synthetic teaching models.
- [My misconception notebook](https://engg1001.sciget.org/?today=mistakes&week=8) offers fixed 7, 14 and 28-day plans using recent errors, overdue reviews and missing practice. A fresh handwritten mock draws on up to four priority topics and changes the inputs from a released simulation hour when available. Walk through the solution line by line and award partial marks. Mock ticks are temporary. Calendar ticks are self-reported. Guidance fades as the existing independent record improves.
- The lecturer’s private heatmap updates after completed checks with at least three replies. Review the suggested intervention, download the generated student pack and keep the separate key private. The semester report separates matched volunteers from group checks, including delayed checks at least seven days after the initial check. Group composition, participation and help can change. The figures cannot establish a teaching effect.
- Export both backups before upgrading or rolling back. End rooms and reopen the course on all devices. The 13.0 upgrade to progress v23 and semester 21 preserves the previous v22 and 20 copies on normal upgrade. Earlier releases cannot read the new files. New drafts, calendar ticks, schedules and practice readings remain local unless exported. Classroom activities send bounded numeric submissions. The site needs no account or Blackboard connection.

## Code Rover 11.0 · Engineering control room

**Venue rehearsal pending.** Publish for supervised, ungraded practice. Before a large lecture, run a Week 8 pilot with 20–30 people on the actual lecture Wi-Fi. In **Live → Lecturer desk → Venue checklist**, enter the expected and observed attendance separately. Record the cold NumPy time, use **Go to next unchecked item** and tick only what you have seen. Check the back row, keyboard, phone and tablet, low bandwidth, disconnection, paper fallback and projector recovery. **Save pilot report** includes outstanding items. A completed checklist is a self-report. Simulated students cannot establish venue readiness.

### A first session

1. Use **Check classroom**. Open **Classroom campaign → Engineering control room** and choose an island power grid, city transport or a Mars settlement. Run all three shifts. Students rotate across three desks. Each desk needs at least three submissions and at least half correct to operate fully. Otherwise the source adds no extra capacity, transfer loses another two units or the consumer cannot draw reserve. The reserve rises to six on a fully successful shift and drops by two to a minimum of zero otherwise.
2. Choose the next fault before closing a shift. Its effect starts on the next prompt. Try a supply outage, a damaged transfer or a demand surge. Review the delivery history with the room. In a small group the fallback can prevent full delivery even with correct answers.
3. In **Class vs lecturer**, choose a starting defect. Students submit a test input and its expected output. A valid prediction must also expose the bug. Use **Incident investigation** to compare three flow meters, calculate a signed correction and defend one of three explanations aloud. Only integers go to the room. The oral defence is unmarked. Results from small or unanimous groups can reveal individual answers.
4. Close the semester with **Home port**. The animation and its text log show all 14 systems. Live repairs take priority over spares from relay stations, beacons and city links carried by the lecturer. Remaining systems use reserve so a missed week cannot block docking.

### Independent practice

- **Learn, Practise, Live and Exam** open the existing course, games, classroom and revision tools. All weeks remain accessible without an account. The live room requires a connection. Install solo practice before going offline.
- [Execution microscope](https://engg1001.sciget.org/?today=memory&week=8) steps over calls and advances to a displayed change in a recorded run. Compare a view and a copy using array coordinates, byte strides and buffer labels. It shows at most 200 events, six calls and four arrays of twelve cells, with abbreviated values.
- [My misconception notebook](https://engg1001.sciget.org/?today=mistakes&week=8) connects local mistakes and lecture repairs to new engineering problems. It keeps ten recent attempts per week, including the first prediction, hints and later repairs. Two consecutive correct first answers without hints remove planning prompts. A miss brings guidance back. Print a fresh paper and its separate matching key, or continue to a personalised mock or written practice. These records do not predict grades.
- [Engineering field labs](https://engg1001.sciget.org/?today=fieldwork&week=8) use synthetic data for solar storage, structural movement, autonomous vehicles, flood depth, optical signals, traffic queues and reliability. Each model includes assumptions, 24 records, a slider, a text table and CSV inputs. Write a Python function, then test it on the displayed series and changed inputs. Solar and vehicle policies can trade performance for margin within the constraints. The models are simplified teaching examples.
- On regular connections, focusing the Python editor in a field lab prepares Python locally. Select **Low bandwidth** above the editor first to defer preparation until testing. The first interpreter load can fetch requested packages alongside its dependencies. The classroom defaults to loading on Run when the browser reports data saving or 2G. **Low bandwidth** also defers automatic preparation on other networks. No draft runs automatically.

### Teaching review and storage

The private touch desk suggests a teaching move using completed checks with at least three responses. **Teach → Lecturer tools → Results and backup → Semester analytics and backup** includes a searchable demonstration and intervention library. Open **Semester misconception map** for a timed 50-minute tutorial, a separate tutor guide and follow-up plans that require approval. Label completed sessions under **Compare teaching approaches**. The evaluation download compares each session’s last eligible result for matching weeks, tasks and stages. Groups, examples and help can differ. Results describe practice and cannot establish a teaching effect.

Export both backups before changing versions. Progress v21 and semester 19 retain the previous v20 and semester 18 copies on a normal upgrade. The older app cannot show newer work. Changes during rollback merge on return. End rooms before changing versions, then reload online and update installed practice. No Blackboard connection is used.

## Code Rover 10.0 · Engineering teamwork

**Venue rehearsal pending.** Before a full lecture, rehearse in the venue with 20–30 people. Use Week 8, a phone starting Python for the first time, keyboard and touch controls, the back-row display, a disconnect and rejoin, and the offline paper fallback. Simulated rooms cannot establish campus Wi-Fi coverage. Everything here is ungraded. The service checks numbers and cannot verify Python authorship.

### Before class

Open **Live**, create a room and select **Check classroom** on the lecturer screen. Allow the projector window and move it to the second screen. If the pop-up was blocked or you closed the display, allow pop-ups and select **Check classroom** again. **Stop check** cancels unfinished tests. The check confirms a display reply, room service status, hashes of an installed offline copy and a small Python and NumPy calculation. It can download the runtime. The copy is optional. Install it online under **My files and device**. Rehearse a cold start offline as well.

Creating, joining and resuming a room require the current classroom version, including tutor invitations and tablet remotes. Save drafts and reopen the course online. Use the same tab to resume a lecture. The current activity returns from the room. The teaching plan and the **Venue checklist**, counts and timings resume from tab storage if available. Download observations before leaving. On a disconnect use **Emergency lesson** for a local student sheet. A disconnected tab cannot pause the room. The teaching desk suggests a text poll at 10% and paper at 25% when either startup failures or slow connections reach that share of online seats. Only the lecturer can change the activity.

When restoring student progress, leave the option to combine seven-day checks, after-class reviews and city links selected to keep those records on this device. Other solo work is replaced by the backup. Export a copy first.

### Eight classroom activities

Choose a week and open **Classroom campaign**. Each activity has three lecturer-paced stages. Students test in Python on their device and submit a number or six speeds. A crew table needs at least three entries per crew in every stage. A class signal needs three replies. Unanimous results can identify answers in small classes. Students can receive their own result after each stage.

- **Engineering Forensics** compares simulated bridge, satellite or power-station readings with a reference. Find the faulty sensor, measure the signed bias and correct a new reading.
- **Prove Me Wrong** asks for an integer that makes a proposed rule disagree with its specification. Try equality, a signed difference and a partial load.
- **Mission Control Live** transfers solar power into water and then oxygen. A stage needs at least three entries and half correct for full supply. Otherwise a reduced reserve keeps the next stage playable.
- **Python Olympics Relay** rotates three channels. Each successful channel contributes to the next calculation. A channel below three entries or half correct hands on one reserve unit.
- **The Impossible Exam** breaks one engineering brief into area, capacity and trips. Students can reveal three private hints per stage. Results can include assisted work.
- **Autonomous Rover Cup** asks for a Python controller for six sensor states. Test a function locally, then send its six speeds. The server scores the table again. Each heat adds a crew's rounded mean distance. Aim for at least 54 of 60 individually.
- **Mars cities** runs a semester engineering project. Select and confirm the tutorial. Tutorials 1–4 supply power, water, food and parts in a cycle, repeated through Tutorial 24. Each city can earn one link per teaching week by passing all three heats as a class. Links add crates to the next city. Under **Semester analytics and backup → Engineering Olympics and space station**, download tutorial results and merge them between classes. Repeated files cannot add the same link twice. Shared progress depends on the lecturer carrying the file forward. Students can revisit the combined network in **Mars · the supply line**.
- **Home port** divides 14 systems into groups of five, five and four. Each student takes a different assigned task each stage. Backup systems cover missing or under-strength groups, so even a small tutorial reaches the ending.

### After class

**Revise → After class** lists missed coding rallies and settled crew tasks and opens a fresh engineering problem after seven local calendar days. A classroom activity schedules a check even when the student makes no mistakes. The list keeps up to 12 lectures per topic and 24 distinct repair tasks per lecture. It stores exercise references and first outcomes locally, without room credentials, submitted answers or external reminders. Additional exam practice is always available. In **Trace practice**, predict three values, explain which line matters, compare the trace and try changed inputs. Only the numbers are checked. The explanation stays in that view.

Under **My engineering portfolio**, choose projects and optional lecture examples from this tab. Preview the cells before downloading the Jupyter notebook. An untouched step includes its starter. Outputs and execution counts are cleared. Private mock papers are excluded. Check code and notes for personal details before sharing.

Under **Teach → Lecturer tools → Results and backup → Semester analytics and backup → Semester misconception map**, inspect the latest eligible check for each task. A result below 70% flags it until an eligible recheck. Repeated misses take priority. Preview a follow-up or save separate student sheets and tutor guides for up to four topics. The private evaluation distinguishes task responses, confidence ratings, group checks at least seven days apart and matched volunteers. People may answer repeatedly and groups can differ. Use the results to guide discussion. They cannot establish learning gains.

### Upgrades

Export student progress and semester backups first. Progress v20 and semester 18 read the v19 and semester 17 records and retain the earlier copies on normal upgrade. Older builds cannot read new exports. New tutorial files with city links use the second format and accept first-format imports. End active rooms before deploying or rolling back. Ask all participants to reopen the course online and update any offline copy.

## Code Rover 9.0 · Orbit

**Venue rehearsal pending.** First run the Week 8 room with 20–30 volunteers. Check cold Python startup, screen readability, keyboard and touch use, disconnection and rejoin, and switching to the local paper sheet. A synthetic classroom cannot measure venue Wi-Fi. Use these activities for ungraded practice. The service checks numeric answers and cannot establish authorship.

### Student route

Use **Home**, **Learn**, **Play**, **Revise** and **Join class**. Existing links still open their activity. Under **Trace and repair** students predict three values on paper, replay the first difference and practise a related prerequisite. Change the explanation style between a visual trace, substitution and a practical example.

The repair lab makes new practice versions for all 14 weeks, with separate printable sheets and tutor keys. Mark reasoning out of two and structure out of one using the rubric. A deliberate Python run checks syntax for one point and three examples for two. An optional tutor total supports a face-to-face moderation discussion. These are unofficial practice marks. Begin the seven-day plan to revisit difficult topics and their prerequisites. Days follow the local calendar. An uncompleted day remains available. A successful trace ticks one eligible day. The downloadable Jupyter notebook includes local work and new examples for recorded mistakes. Read it before sharing or running any cell.

In **Play → Run the Mars supply line**, program a loader and courier with up to twelve integer orders. Budget energy, schedule the daily fault stop and meet at stop 4, 5 or 6 to pass the pod. The log gives every tick in text. Collected components change appearance only. The 3D view combines solo deliveries with public shared plots, station systems and weekly beacons seen on this device. Your lecturer carries the shared world between rooms using the semester record.

### Six classroom activities

Launch from **Live → Classroom campaign**. The lecturer controls three stages. One numeric response per student per stage counts. Room changes, duplicate entries and late results are checked on the server. Standings need at least three entries per crew in every stage. A unanimous result may still reveal individual choices. A weekly beacon requires three or more responses and at least half correct in all three stages.

- **Students vs Lecturer** lets the lecturer write a faulty return expression for the displayed specification. Use integer literals, x, parentheses, +, -, *, // and %. The expression must work on the whole input range and have a counterexample in each interval. Students submit one counterexample per interval.
- **Human Computer** rotates registers through the crews as variables, memory and function arguments. Rounding the crew mean transfers actual class inputs. Reference values keep the activity moving if a crew struggles or numbers are small.
- **Build a Space Station** assigns one of six interfaces by tutorial. Write a Python class and test the prototype, cold start and bounded bus. Only the six numbers travel. A qualifying build activates the matching standard interface in the shared bus. Other systems run in bypass until commissioned.
- **Engineering Olympics** combines materials, water and circuits. The animated relay shows crew accuracy. A tutorial gets up to 300 points from its three class percentages with at least three responses per event. Confirm the tutorial on the host computer at the finish. In the semester planner, download or merge tutorial files to carry the map, stations, beacons and best weekly scores across devices. These files are editable.
- **Mystery Machine** asks students to infer linear, quadratic and periodic rules from examples. Run a Python function locally and send its three predictions.
- **Code Auction · engineering toolkit** combines numeric engineering tasks with sealed crew bids on a converter, a sensor and a route planner. Winning crews pay their rounded mean bid and recover delivery points. Positive ties share the item. Unspent credits score at the finish.

Use functions after Week 3 and the class project after introducing objects. Start with a low-stakes prediction before opening a timed exercise. For a classroom of fewer than twelve, expect friendly practice without crew standings.

### Private teaching tools

Open the dashboard's **Touch controls** for prerequisite paths, tutor dispatch suggestions and the local emergency lesson. Suggestions use completed checks with at least three responses. The map keeps the weakest task visible for each week. A low rate is a reason to ask another question. Each intervention remains the lecturer’s choice. The emergency lesson opens immediately on the lecturer's screen, requests low bandwidth and a paper pause when possible, and provides a student sheet without a key. During a disconnection the emergency lesson, student sheet and recap are available above the disconnect button using the last received data. They cannot pause the class offline. Check the pause confirmation and resume the room after connectivity returns.

Download the lecture recap before ending the room. It includes examples published in this tab, currently approved questions and completed group checks. Check for personal information before sharing. The semester comparison includes task responses, weak concepts and delayed checks at least seven days after an initial check. Groups can differ and the same student can answer many tasks. Do not infer individual improvement or an effect of teaching.

Progress v19 and semester 17 read v18 and 16 while preserving their previous copies on ordinary upgrade. Older builds cannot read new exports. Export both backups before moving versions or devices. For a rollback, end active rooms first and have students reopen the page. The optional offline copy must be refreshed after an update. The local room, offline and load checks include the six activities and new practice routes.

## Code Rover 8.0 · Interactive lectures

### Try the Week 8 lesson

1. Open [Week 8](https://engg1001.sciget.org/?week=8), then **Teach → Lecturer tools → Other activities and teaching guides**. Choose Week 8 and the Tuesday lecture. The proposed S1 2027 timetable offers 55 sessions across 14 weeks, with no Friday lecture on the Week 5 public holiday. Applied classes and practicals revisit earlier material where scheduled. Check the dates and topics against the confirmed course timetable.
2. Expand **Week 8 · Human NumPy pilot for 20–30 students**. Print the student worksheet and lecturer key separately. Keep the dashboard and answers off the projector. Ask for a prediction on paper before starting Python.
3. Choose **Open session and projector**. Move only the projection window to the public display. Each activity waits for the lecturer. The timetable leaves custom plans intact. Have students [prepare Python](https://engg1001.sciget.org/?today=ready&week=8) and scan the room QR code.
4. Use the private teaching desk after a stage closes. With at least three responses, it offers a diagram, analogy and short worked example for a 90-second intervention. Review the evidence and choose whether to share a demonstration. The desk offers the live demo button after the whole game closes. Replies mix support levels and may come from different students.
5. Compare the two paper predictions and record counts in **Venue checklist**. Keep task attempts and correct responses separate. A change in group responses cannot establish individual learning gains.

**Venue rehearsal pending.** Use the Week 8 sheets with 20–30 people before a large lecture. Try cold NumPy loads, a mid-round reconnect, the paper fallback, different phones, keyboard navigation, screen readers, zoom and back-row readability. Record participation, barriers and interest in playing again. Simulated rooms cannot measure these conditions.

### Six three-stage games

- **Human NumPy** gives each student a row and column. Predict a slice, Boolean mask and broadcast offset, then compare the projected array.
- **Mars Stock Exchange** runs Python decision tables through supply shocks. Inspect the price history and final inventory.
- **Rover Football League** turns keeper and striker tactics into a three-fixture tournament with 3D replays and text scores.
- **Python Factory** links four crews' station rules in a production line. Follow six parts and compare the finished outputs to specification.
- **Code Detective** asks students to locate a faulty sensor reading and recover its value. Check the time series at reveal.
- **Escape from Earth** revisits all 14 weeks in three groups of systems. Missing groups have backups. A real repair requires a majority of correct responses from at least three attempts.

The games send numbers to the room. The server checks submissions, accepts one per stage and withholds results until the lecturer advances. Game points are ungraded. A result cannot establish who wrote a program. Each crew needs three entries in every stage for championship credit. Smaller rooms can practise, with example crews for market, football and factory replays. Unanimous results can reveal individual choices. Crew assignments follow seat order in each room. The lecturer's semester file carries the best crew result per game and week, so repeating a game cannot double the score.

### Keep practising

- [Home](https://engg1001.sciget.org/?today=home&week=8) shows one next step. Open **Play → Explore the campus** to visit Mars. Explore the campus on foot or drive the rover using buttons or arrow keys. Helmet, suit and paint choices are cosmetic.
- **My live examples** collects up to 30 published briefings and demos in the current tab. New revisions update the same entry until you edit your own copy. View plots and text locally. Add notes, edit a copy, and run code only after checking it. Download the unexecuted Jupyter notebook before reloading or closing the tab.
- [Written exam journey](https://engg1001.sciget.org/?today=papers&week=8) lets you compare handwriting with a typed solution as prompts fade. Take a photo or choose a saved JPEG, PNG or WebP up to 12 MB without names. The app displays it in the current view only. Switching questions clears it. The camera app may keep its own copy. You assess the reasoning and Python checks the transcription for syntax and example output. Personal mocks prioritise repeated mistakes. These activities do not predict grades.

Back up progress and semester plans before switching versions. Progress v18 and semester 16 read the previous v17 and 15 copies. Earlier releases cannot read the new backups, plans or standings. Deploy between classes, end rooms first and reopen the course after any update. Use the staged classroom rehearsal `node test/engineering.mjs --interactive` and `node test/hall.mjs 1200` on the local Worker.

## Code Rover 7.0 · Mars campus

Start on [the campus](https://engg1001.sciget.org/?today=campus&week=8). Rotate the campus or use the five labelled entrances. The launch pad lights up as you solve missions. Each solar array tracks a notebook. Open **Semester finale → Play my flight** for a fly-through and a count of your work. The text log and all destinations are available without animation. Every week and difficulty remains open.

### Practise on your own

- **Start today’s practice** gives a 5–15 minute recommendation and explains the choice. Review due applications, previous predictions, recorded mistakes and paper work. Independent stars use separate days and a transfer check. Game scores, notebook checks and self-marks do not award them.
- [Trace practice](https://engg1001.sciget.org/?today=practice&week=8) lets you predict the output of a short example and step through the values. Choose **Review in 7 and 28 days** to schedule another attempt.
- [Written exam journey](https://engg1001.sciget.org/?today=papers&week=8) offers a structure, a reasoning cue and a blank page on different versions of the question. Write on paper first. A transcription is optional. Check an example in Python, compare two approaches and record syntax and logic separately. The timed mock uses the existing exam controls. All scores and criteria are unofficial.
- [Engineering notebooks](https://engg1001.sciget.org/?today=studio&week=1) connect flood runoff, solar generation, simulated imaging, a model vehicle, bridge vibration, satellite packets and battery capacity to the course. Each has four editable cells. Choosing a teaching week opens its suggested notebook. A link to a specific project opens that project. Without either selection, the workshop resumes the first unfinished draft. Run through a cell to rebuild its dependencies in a fresh JupyterLite kernel. The first failed check stops the run. Review imported drafts before running anything. Exports include setup, prompts and your current code with no recorded outputs. A portfolio contains all seven projects. Examples and synthetic measurements are for practice only.

### Teach a class

In **Teach → Lecturer tools → Other activities and teaching guides**, choose the week and **Start W… with projector**. The one-click sequence leaves your edited plan alone. Allow a projector window and keep the dashboard on a private screen. Advance the briefing, opinion poll, initial check, code example, explanation and retry. The stock code example has a replayable diagram. Editing the code removes its diagram. Play a crew game and coding rally, use the paper task, then collect feedback and an exit response. Allow about 50 minutes and skip activities if time runs short.

**Classroom campaign** also offers each game separately. Students can test and revise locally. Send one set of numbers per phase. The server checks bounds and recomputes outcomes. The lecturer advances each of three phases.

- **Mars Mission Command** gives each of four systems its own calculation. A system with at least half correct supplies a reserve. Small classes receive backup reserves.
- **Code Heist** carries a digit through three locks. At least half of three or more entries must be correct to open a lock without a backup.
- **Python Tower Defence** models one drone arrival per tick until the wave has arrived. Choose burst, beam and slow towers within a 12-token budget. Each tick applies damage to the remaining wave.
- **Engineering Hackathon** asks for a day and night microgrid under a material budget. Test both outputs. These two design games award 90 points for meeting the target and two per unused token up to 100.
- **Break My Code · crew traps** asks for a boundary and its correct reference output. Three matching valid choices can set a rival trap. Otherwise the simulator supplies one. Compare the rival readings with the reference and find the failing input, then try the mirrored boundary.
- **The Impossible Graph** asks you to repair a misleading offset, uneven time spacing and wrong units using the raw readings.

Standings use crew means, with three responses per crew in every phase. With fewer entries the class plays for practice. A unanimous result can reveal an individual choice. Never use these activities for marks. The room receives numeric entries and cannot establish authorship.

The private touch desk suggests a teaching move from completed checks with three or more responses. A follow-up replaces the initial concept check for that suggestion. Use the existing revision worksheet and lecturer guide for follow-up. **Teaching reflection** combines eligible clarity, pace and confidence ratings with paired application checks and questions about writing without a keyboard. This is a classroom reflection aid. It cannot establish a teaching effect or substitute for a SECaT survey.

### Release and rehearsal

Progress v17 and semester 15 retain the previous device records during a normal upgrade. Older builds cannot see new drafts or plans. Export both backups before a rollback. Keep earlier backups for the earlier build. End active rooms before changing releases and reopen old tabs. Each student may opt out of saving. No Blackboard connection is used.

**Venue rehearsal pending.** Start with 20–30 people in the intended room. Use [Before class](https://engg1001.sciget.org/?today=ready&week=8) to time Python and save a device checklist. Try a cold start with NumPy, back-row reading, keyboard and phone controls, one disconnection, a tutor visit, the paper fallback and a crew game. The local load test uses simulated clients. It cannot verify campus Wi-Fi, the projector or physical devices.

## Code Rover 6.0 · Cooperative engineering

### Try the new class sequence

Open [Week 8](https://engg1001.sciget.org/?week=8), choose **Teach → Lecturer tools → Other activities and teaching guides → Week 8 · engineering pilot → Start engineering pilot** and allow the projector window. Keep the lecturer dashboard private. Students join by QR or room code. The pilot leaves your weekly plans alone. It records a session when people participate. For a standalone activity, use [Live](https://engg1001.sciget.org/?live=1&week=8) → **Create room → Classroom campaign**.

1. Project the station briefing and take the pump poll. Close it to show totals, even for one vote. In Code along, read the NumPy example and ask for the two printed lines before anyone runs a private copy.
2. In **Emergency • Save the station**, teams have 24 units to allocate. A power deficit reduces cooling, which can knock out water filters. Test a plan in Python and submit once per stage. Advance through three failures. The class average uses whole units, with spare units going to the largest remainders. Fewer than three entries use a practice plan.
3. In **Build your own robot**, set priorities for value, travel distance and steering before and after collecting six energy. Test the robot, submit the six settings and watch the crew replay. Each crew votes on each setting. The room scores all four starting corners to balance the arena. A tie for a crystal shares its energy. The replay shows the first heat.
4. Finish with the handwritten task and exit ticket. Export the semester before leaving a shared lectern. A course backup can contain private lecture material and should stay with the teaching team.

### More crew activities

- **Mars Stock Exchange** takes a six-cell policy for buying, selling or holding ore. Price and inventory determine each trade. Completed trades influence the next price. Crew cash and stock carry across three days. Individual feedback compares a solo trial with holding.
- **Sabotage the Rover** asks crews to choose a sensor fault and a trigger. Rival crews can probe it and identify a counterexample with the correct reading. Each fault comes from a bounded simulation.
- **Python • Find the impostor** challenges students to trace the first broken component. The next component receives what the previous one actually sent.
- **Semester Championship** has a prediction, repair and sprint. Choose the correct tutorial before launch and confirm it before finishing. Each heat needs three submissions and contributes equally. **Tutor → Semester Championship** keeps the best result per tutorial per week, shares tied trophies and totals all 14 weeks. The grand final combines Weeks 5, 8 and 14. Import the results files from other tutorials here. Re-imports count once. The football cup stays separate.

In all eleven crew games, students can switch between guided, independent and stretch practice for the same points. This choice stays on the device. The early Human Python, city and auction tasks use simpler expressions. In the new engineering games the room receives numbers or short decision tables. It never executes student Python. Each stage accepts one contribution per seat. Competitive crew results require three responses per crew. Small groups can use practice opponents. A unanimous group result or a visible strategy may let classmates infer an answer. These activities are ungraded. The service cannot establish who wrote a solution, and tournament files are editable.

### Practise privately

- Open [My independent record](https://engg1001.sciget.org/?week=8&today=proof). Mistake flashcards draw on the error categories stored in this browser. A new mistake makes that card due. The first attempt of the day schedules the next review. Guided cards never earn independent credit.
- **Exam readiness forecast** combines independent checks, delayed applications, separate self-marks and optional exam dates. It suggests a next activity and shows where evidence is missing. It cannot predict a grade.
- In a mission, choose **Visualise → Predict each change with Pip**. Compare your prediction to a recorded Python value and jump to the line that changed it. The animation shows calls, variable values and up to six cells from one list or array. Replay stops at 200 events or the size limit. The coach can locate a mismatched prediction. It cannot infer private reasoning.
- [Transfer to paper](https://engg1001.sciget.org/?week=1&today=crossing) lets you write on paper or the pen pad, transcribe the solution and run a Python example check. Ink is temporary. Only typed work can be checked. Download offline practice before losing connectivity. Live rooms require a connection.

### Preview an earlier lecture

Under **Lecturer tools**, select **Preview saved lecture** if your semester backup has a different sequence for this week. Only a launched step goes to the class. Review imported material before presenting or running code.

Open **Touch controls** in the private dashboard. After a stage closes, three or more responses can trigger a demonstration or an extension suggestion. Recurring errors need three matching reports. You decide whether to open a demonstration or take a proposed branch. **Semester trends and next tutorial** groups observations by topic and task, keeps delayed and paired responses distinct and generates a student worksheet, tutor guide and follow-up presentation. Participation and help vary between groups. Counts describe submitted answers and cannot establish teaching effects.

### Upgrade and venue check

Progress v16 and semester 14 retain the previous device records on upgrade. Export both backups before switching devices or rolling back. Files with new fields and plan steps need the new release. An older page cannot show new work. End live rooms between releases, then reopen the course on all devices. A cached offline copy can be replaced from the offline controls.

**Venue rehearsal pending.** Use 20–30 volunteers before a full lecture. Check back-row readability, keyboard and touch use, Wi-Fi and cold NumPy startup. Include late joiners, a dropped connection, tutor help, one paper-only participant and a complete crew race. Verify the projected view and export the class report. Use the printable emergency kit if a device cannot load Python. Synthetic sessions cannot establish campus capacity.

## Code Rover 5.0 · Constellation

### First flight

- On [Today](https://engg1001.sciget.org/?today=home&week=8), continue the suggested activity or choose any of the 14 planets. Use **Choose a planet** for keyboard navigation. **Outfit the crew** changes the astronaut, rover and Pip. Appearance, sound and motion never affect points.
- [Build visually](https://engg1001.sciget.org/?today=hands&week=8) lets you drag values, steer loops, connect functions, paint an array, sketch a graph, assemble objects and sample storms. Each model has a visual challenge and real Python. In Week 8 select 7, 3 and 4 down the second column. Predict the sum, then press **Test in Python**. Edit the program to try another idea. Drafts follow each model on this device. Restored code runs only on request. Load the visual design again to try for the badge.
- **Prediction practice** draws on local error history. Compare worked examples, predict another output and use Visualise on your own program. [My independent record](https://engg1001.sciget.org/?today=proof&week=8) distinguishes visual badges from successful first predictions on different days and a delayed application. These are practice milestones.
- The [written challenge](https://engg1001.sciget.org/?today=written&week=8) can fade the scaffolding. Handwrite or type an answer, then compare two approaches and test a boundary case. **Mark with a partner** is optional. Agree together before showing paper or screens. The three partner decisions stay on this screen only. Repeated mistakes also inform the personal mock.

### Run a class

Open **Teach → Lecturer tools → Other activities and teaching guides**, choose the week and expand **Mission Control**. Launch the presentation from a private laptop. Move the separate display to the projector. Use the desk or remote to advance through an introduction, a coding demonstration, Human Python, a weekly crew game, Class vs the Universe, paper and exit. Launch any game separately in Live. Every stage needs a lecturer action. Students can join late.

- **Human Python** gives each student a private value. Apply the expression, rotate registers, then accumulate. Correct entries are added to each register. With fewer than three inputs to any register, the whole set uses labelled practice data.
- **Mars City Builder** turns a Python allocation of at most 24 units into air, water and power towers. Supply 90% of each service for a personal success. Each district builds its crew’s average, rounded down. With too few players use a pooled class design from three entries, or practice blocks.
- **Code Auction** gives each crew 30 energy across three auctions. Bid at most 12 per round on operation counts. The most popular choice and average bid represent a crew. Highest bidders pay and win, ties share access. Unspent energy scores too.
- **Debugging World Cup** seeds four crews, runs two semi-finals and awards gold and bronze from the final repairs. Each week has its own three repairs. Correct proportions determine each match. Ties use the previous seed, initially a rotating draw.
- **Class vs the Universe** starts with a route vote. A tie or fewer than three votes selects Orbit. Orbit gives one shield. Surface rescues count twice toward future shields. At least half correct on each subsequent problem earns a shield. A miss costs one. Both checks need three entries before the lecturer carries the result forward. Missed weeks remain open. A rescue needs a shield and a pass on at least one check. Replay cannot erase the strongest rescue for a week.

The three crew contests need at least three responses per crew at every stage for competitive results. Otherwise they run as friendlies with practice exchanges or brackets where needed. The server scores numeric entries. These games cannot establish who wrote a solution. Keep them ungraded. Unanimous results and small groups can still reveal individual choices.

**Touch controls** shows aggregate participation privately. Each dot represents one percentage point. Closed checks with at least three responses inform teaching prompts and a printable ten-minute tutorial per priority. Keep the guide on the lecturer screen. Counts describe responses and may include the same people at different stages.

### Upgrade and rehearsal

Export progress and the lecturer semester before changing machines or rolling back. Progress v15 and semester 13 can read the prior versions. Older builds cannot see newer activities or work. Close live rooms between releases and reopen the site. The lecturer’s device carries chapter outcomes between rooms. No course login or grade transfer is involved.

**Venue rehearsal pending.** Try the presentation with 20–30 people before full lecture use. Include a fresh NumPy download, a late arrival, a reconnect, keyboard and touch input, a paper fallback, a view from the back row and a semester export. Simulated seats cannot verify venue Wi-Fi.

## Code Rover 4.0 · Living World

### Run the Week 8 lecture

1. Choose Week 8 in [Teach](https://engg1001.sciget.org/?teach=present&week=8). Under **Lecturer tools → Other activities and teaching guides → Preview another activity**, choose **Living World**. Start the activity and advance each step yourself. **Hide QR code** gives the activity more space.
2. Start recording in the private dashboard if you want a local replay. After the opening check, use **Code along → Trace privately** on a short example you trust. It runs locally once. Inspect the preview before publishing each recorded step. The class sees the full program with the chosen step, variable values and printed output. Keep private material out of all three. Students can predict the next change on their device. An active lecture recording includes these reveals and a practice checkpoint after a complete trace. Use short examples. Recording pauses at 120 frames or 200 KB. Repeated steps reuse one saved copy of unchanged code. Download before reloading. Students can open the file in [Lecture replay](https://engg1001.sciget.org/?today=playback).
3. At the [test track](https://engg1001.sciget.org/?today=track&week=8), read the NumPy speed column and repair the code. Live heats require the week's reading. Student Python checks the repair on three inputs. Week 8 checks an actual one-dimensional NumPy array against all ten speeds. The room receives numbers only and independently scores the lap. It cannot establish who wrote the code or which Python features they used. Keep the activity ungraded.
4. Try free practice twice to compare split times, charge and the fastest scoring personal ghost for the same weekly track. Finish missions, telemetry repairs or grid courses in 1, 3 and 7 different weeks to unlock visual parts. Paint and equipment leave live scores unchanged. For a class-built world, design and test tiles in [Gale Circuit](https://engg1001.sciget.org/?today=circuit&week=7). Authors opt in before offering a track. The lecturer reviews it and players can keep the approved track for practice.
5. Send the four crews into Shared Mars. Vehicles show the latest accepted landing per crew. Shift changes bring new skies and power budgets. The lecturer's semester record carries buildings and positions between rooms. Export a backup before changing machines. A **Surprise drill** pauses play for a short paper prediction. Resume from the same activity. In Week 14, **Semester rescue** combines current repairs and earlier relay work with emergency backups. Everyone can return home. The display distinguishes all three sources.
6. End with the handwritten challenge and exit ticket. **Touch controls** shows participation, the weakest released task and suggested action. A task needs at least three responses. The suggested revision worksheet uses up to three topics below 70% and leaves the figures out. Download the guide separately. Students can also open these practice resources themselves.

### Study on your own

- [Beginner mode](https://engg1001.sciget.org/?today=beginner&week=1) puts one decision at a time next to Pip. Use **Focus on this step** to collapse the selectors. Music and effects start off and can be enabled independently.
- [Digital twins](https://engg1001.sciget.org/?today=sandbox) connect 41 Python readings to a graph and a rotatable 3D model. Scrub through any run. Enabling automatic runs applies to edits and slider changes in this model only. Pasting turns it off. Models are illustrative.
- [Textbook](https://engg1001.sciget.org/?today=book&week=8) experiments can be traced with a line pointer and variable diagrams. In missions, open **Explain my mistake** for a Python error. Request another hint or replay the program to inspect values.
- [Exam Simulator Pro](https://engg1001.sciget.org/?today=written&week=8) offers practice checks, completion suggestions, planning cues and pen-only work. Move down a level on the next attempt. The comparison records the most support opened. Pen strokes are temporary. Transcribe your work before sealing it and self-mark against the example. The app does not read or grade handwriting.
- [My revision playlist](https://engg1001.sciget.org/?today=mix) prioritises due applications, repeated mistakes, confidence mismatches and paper work. A weekly mission starts a seven-calendar-day wait before a new problem in a different setting. Older completed weeks start when you first open the playlist. The first prediction stays on your device. This is practice, with no identity or assessment integration.

### Release and pilot

**Venue rehearsal pending.** Enter the expected headcount before students arrive. The pilot panel records first observed Python readiness, elapsed time to 50% and 90% readiness and connection problems. Use a 20–30 person trial, including actual tablets, accessible controls, back-row viewing, a Week 8 cold start, a disconnect, a paper switch and all three heats. Enter group attempts and correct totals before and after. Results below three are withheld. Unpaired observations cannot show an individual learning gain.

Export student and semester backups before rollout or rollback. Older tabs use their previous formats. End rooms and reopen the course after a release. The deployment verifies the offline manifest, hashes and browser media types on the staged Worker and public domain. To check a second location with the exact downloaded artifact, run `node apps/code-rover/scripts/verify-course.mjs path/to/engg1001` there. The reported Cloudflare edge identifies the route observed. It cannot certify classroom Wi-Fi.

## Live 3.0

### Start with Week 8

[Today](https://engg1001.sciget.org/?today=home&week=8) offers **Learn**, **Play**, **Live** and **Prepare**. You can change week or use the activity menu at any time. All 14 weeks are available without earning points.

1. Open the [interactive textbook](https://engg1001.sciget.org/?today=book&week=8) and the [paired Python lab](https://engg1001.sciget.org/?today=compare&week=8). Predict the outputs of two related programs and choose your confidence before running either. Skip to practice if you prefer. The private [confidence record](https://engg1001.sciget.org/?today=confidence) counts the first prediction on each pair and excludes skips and retries. Try at least five weeks before interpreting it.
2. Run both cells and scrub through up to 200 recorded events per program. The controls revisit snapshots in event order. Object numbers belong to one run. Editing a program clears the comparison. Ask for one clue at a time if you get stuck.
3. In [Exam Simulator Pro](https://engg1001.sciget.org/?today=written&week=8), write on paper, seal your transcription, then test a separate working copy. Self-mark with the practice guide. The app does not read handwritten programs. [Real engineering data](https://engg1001.sciget.org/?today=datasets&week=8) adds a second brief to each of five recorded samples. The new design limits are fictional.
4. Use the [test track](https://engg1001.sciget.org/?today=track&week=8) to try a Python strategy before joining the Grand Prix. Lap speeds, equipment and timing are simulated. Personal drafts and the confidence record use existing progress fields. Export a backup before changing devices.

### Teach with the five live activities

Start a room and select a game under **Live → Classroom campaign**. The lecturer advances each stage. Time estimates are guides. Players can enter once per stage, miss one and join the next. The server scores numeric submissions. The class can see crew results, including the best completed-stage lap replay from each participating crew. A small crew can identify its contributors. Use these activities for practice only.

- **Python Grand Prix** has qualifying, endurance and final heats. Set one gear and ten speeds in Python. Each sector earns 120 points less elapsed tenths. A flat battery keeps the score for completed sectors. Each crew adds its best result per heat. Highest total wins and tied crews share first place.
- **Engineering Battle Royale** asks crews to redesign a 24-pack supply as loads change. Each crew starts with two shields. Its best design gains one shield at 85 points or loses one below 85. A crew can recover from zero. The highest total with shields left wins.
- **Class vs Lecturer** uses three faulty functions. Each student submits an input from 0 to 60 and the correct result. The class needs distinct counterexamples from half the starting group rounded up, with a minimum of one and a maximum of five.
- **Escape room · three linked locks** divides connected students into pairs and trios. Exchange readings, calculate the shared key and submit individually. The next lock uses the previous key. Request missing clues if a partner is absent. Late arrivals can play alone.
- **Mars Mission Impossible** has two votes and three technical challenges. In **Lecturer tools → Other activities and teaching guides → Preview another activity**, choose **Mars adventure**. Allow 4 minutes for the route vote, 12 for the beacon, 10 for power, 5 for cargo and 9 for the paper prediction. A tie or empty vote takes the first option. Half of submitted answers must succeed to recover a cell. Use emergency extraction to finish early.

### Manage the room

Open **Touch controls · lecturer only** on the private dashboard of the host device. Use the separate projector window for the class and the remote for walking around. Opening another host session takes over the room. After an incorrect or missed task, a private catch-up card offers a shorter example. Run through it and rejoin the next stage. It sends no results and awards no live points. Celebration effects respect reduced motion, pause and low bandwidth.

Before class, save the **Emergency kit** student sheet and separate private guide from **Other activities and teaching guides**. **Paper fallback** requests low bandwidth and a pause. Check that the room confirms it. If the connection is already down, distribute the saved exercise, keep the room open and resume when reconnected. Keep paper results separate from live totals.

The private misconception map includes closed tasks with at least three responses. Below 70% suggests another example. Groups vary, and unanimous results can reveal individual answers. Download teaching notes at the desk or under **Latest class · teaching report** in semester analytics. These describe observed responses and suggest next steps. They do not measure learning gains. Semester storage advances from version 10 to 11 and keeps the previous version for rollback. Export the semester before upgrading or rolling back. The previous app cannot show new plans or reports saved in version 11.

**Venue rehearsal pending.** Before a full lecture, rehearse Week 8 with 20–30 people. Check the QR from the back row, Python downloads, touch controls, a late arrival, a dropped teammate, a paper switch and a full three-heat race. Local load simulations cannot establish how the room's devices and Wi-Fi will perform.

## Aster Station

### Run a Week 8 rescue

1. In [Teach for Week 8](https://engg1001.sciget.org/?teach=present&week=8), choose **Lecturer tools → Other activities and teaching guides → Preview another activity → Aster Station**. The preview leaves saved plans intact.
2. Start the activity. Each teaching choice offers two paths that rejoin at the next step. The room keeps its launch sequence across reloads.
3. Let students join by QR or room code and wait for Python to warm up. Low bandwidth mode waits for the first run. **Hide QR code** hides the join panel, enlarges the content and keeps the room number. Code along can publish while typing. Use the display’s line controls to trace a published revision.
4. Ask for a runoff prediction and a class decision. When you count votes the winning route sets the coding conditions. A tie or empty ballot follows the first route. The next chapter remembers the previous decision through the lecturer’s semester record. Any week can run on its own.
5. Students choose guided, independent or extension work privately. Each path evaluates the same model on a different number of cases. Extension adds a whole-dataset check. Students send numeric results, or request another example. The latter counts as needing practice. During coding they may also choose a seating zone and request a tutor. The private dashboard can assign or resolve a visit. An invited tutor can claim an available request and resolve their own. The visit list clears at the next stage.
6. Open the **Paper checkpoint**. Ask students to write a prediction using the new input, then submit. A class pause suspends submissions, so resume before collecting answers. Reveal and debrief. The private intervention guide uses completed stages with at least three responses. Below 70% it recommends another example. The students responding can differ across stages. No support-level breakdown is published. A lecturer can infer each answer when all students who respond are correct or all are incorrect, including in groups of three. Choose what to do at the next branch on the private dashboard.
7. Give students a moment to open **My personalised recap**. Today keeps the latest rescue per week, a targeted next task and a text download on each device. A student who leaves before a reveal may have an incomplete recap. Finish with Code along, the championship and an exit ticket.

### Build, diagnose and explain

- [Week 8 incident](https://engg1001.sciget.org/?today=drill&week=8) asks for a prediction before coding. Write a Python model to find the altered sample in a simulated recorder log. All 14 weeks have fresh case sets and a text version of the plot.
- [Teach Pip](https://engg1001.sciget.org/?today=teach&week=8) challenges a misconception with a new input. Students write their own explanation for reflection. Only the selected rule and numerical follow-up are checked.
- [Exam readiness](https://engg1001.sciget.org/?today=evidence) separates paper evidence from independent program passes and puts missed questions first. Self-marking and local hints limit what can be inferred. These are practice suggestions, not predicted grades.
- [Memory Playground](https://engg1001.sciget.org/?today=memory&week=5) lets students change an integer at a recorded step, then replay the source and inspect aliases. Up to 16 numeric targets are offered from simple names, lists, dictionaries, instance attributes and writable numeric NumPy arrays. Choose another step for a different view. Each edit starts from the original source.
- [Gale Circuit](https://engg1001.sciget.org/?today=circuit&week=1) turns a Python steering function into a rover run. Practise to unlock Treads, Magnet and Long range. Paint a course by selecting a square with the pointer or coordinate list, then choose terrain. A valid 8 by 5 course has one to six crystals and a path within the Scout’s charge budget. The last valid design stays on this device.

### Run a robot championship

Select **Robot championship** in Live or use the preset. With consent, students may offer just the tiles, withdraw before approval or keep their course local. Check the rendered shape privately. Approving one map starts qualifying and clears the other offers. Decline all pending maps to race on the standard course. There are 12 review slots and at most five offers per seat.

All equipment is available to every entrant. Preview four courses, then opt in once. Only compact direction tables and the module go to the service. The server simulates each run and keeps at most eight qualifying strategies. A preset randomized order breaks qualifying ties. Close to reveal the bracket, replay each match and watch the final. Tied heats favour the earlier bracket position. A lone qualifier wins by default. Anyone can spectate. The room can show rover numbers, scores and routes, which can disclose strategy. Consent actions require a manual retry after an interrupted submission.

Teaching activities are ungraded. The service receives the chosen difficulty for checking the submission. It sends that level only to the student. The optional seating zone and rover name are visible to the lecturer and tutors during the coding step. Classmates can infer individual contributions in small groups. No Blackboard connection or student account is needed.

**Venue rehearsal pending.** Use 20–30 volunteers before the first large lecture. Confirm the back row can read the prompt, projector line highlighting, the spread of Python downloads, keyboard and touchscreen use, tutor visits, recovery after a network interruption, paper-only participation and a complete championship. Record observations in the pilot checklist. The local simulations at 30, 800 and 1,000 seats exercise browser clients and a local Worker. They cannot establish campus Wi-Fi or production capacity.

## Odyssey

**Learn** starts a mission. **Play** opens games and challenges. **Live** joins a class. **Prepare** resumes an unfinished mock or opens a revision journey. The Today menu lets you choose any week or activity.

### Three ways to play

- In [Robot football](https://engg1001.sciget.org/?today=football), write a Python function for the keeper and striker. Twelve decisions drive two halves with mirrored kick-offs. Try changing just the keeper, then replay a goal frame by frame with the slider. A draw or win earns practice credit.
- In [Code creatures](https://engg1001.sciget.org/?today=critter), program a moon fox to rest, gather, eat or shelter. The 20-day log gives the energy after each decision. Passing earlier weeks grows the fox and raises its starting energy by up to three.
- In [Emergency response](https://engg1001.sciget.org/?today=story), the radio story runs across 14 open chapters. Route choices change the flood, supply or grid calculations. A successful retry updates that chapter’s decision. Ten supply routes, ten scouting routes or a balance lead to three different endings. Use [Build on Mars](https://engg1001.sciget.org/?today=world) to automate the rover. Open the 3D view to inspect the settlement with arrow keys, buttons or drag. The spaceport beyond the plots is scenery. In Shared Mars the snapshot link includes the 35 map symbols and UTC date. Anyone with the link can view the buildings, with no access to the live room. The snapshot leaves a student's personal city alone.

### From code to paper

After a failed mission, the private coach compares the current result with the previous attempt in this tab. Ask for another clue or replay the run. Open [My knowledge graph](https://engg1001.sciget.org/?today=graph) for prerequisites and a text list. Mastery requires a mission pass and independent recall on separate days with confidence on the latest check. Mistakes and incomplete paper marks indicate review. These labels describe local practice evidence.

After a mission pass, **Try this idea on paper** opens an unfamiliar application of the same concept. The challenge also works independently. Make a prediction and write a function before revealing a solution. Self-mark algorithm, syntax and prediction separately. The optional pen pad is temporary. [My revision calendar](https://engg1001.sciget.org/?today=revision) prioritises gaps including paper attempts. Enter confirmed assessment dates to download all-day iCalendar practice events. A downloaded schedule is a static copy. Replace old calendar events when rescheduling.

Classmates can keep one lecturer-published numeric design per week in the [challenge library](https://engg1001.sciget.org/?today=library). Publication requires an author offer and lecturer approval. Only design settings are copied. Replacing a different saved design asks before discarding a draft.

### Teaching with Odyssey

1. Open **Teach** and choose a week. **Start lecture** with **Present in this tab** cleared opens a read-only projector, starts the plan in a new room and places the materials in the lecturer's private dashboard. If blocked, allow pop-ups and use Open projector window. Move the display to the projection screen and keep the dashboard private.
2. The lecture director updates its advice as responses arrive. It uses pace and help signals and the latest available checkpoint. The classroom digital twin shows up to 14 released aggregates in observed order. A diagnostic point represents its weakest item. Students in successive samples may differ. Move the retry slider to explore a hypothetical outcome. The lecturer controls each transition. The semester report suggests next steps using the latest independent check for each topic. Earlier saved sessions may group checks by type.
3. For **Robot football** in Classroom campaign, choose the tutorial number before launch. There is no default. A planned match waits for a selection. The choice persists for this room in this tab. Check it in the private dashboard and confirm on the lecturer screen before closing. Cancel if incorrect. Each student submits one 12-number policy and the service scores it against the same weekly rival. No Python source leaves the device in this activity. Browser replays illustrate the tactic and the server score counts. A goal difference of one adds or subtracts 12 from 40. Up to 40 more points come from time in attack, with the result bounded to 0–100. After three entries the tutorial earns a result. The best policy per crew also plays the other crews on close. In small classes these scores can be recognisable.
4. In **Semester analytics and backup**, export cup results and merge files from other tutors before announcing the travelling trophy. Scores add each week's average across all participating entries, including repeat rounds. Consistent tutorial numbers and the same teaching weeks make comparisons useful. Each room has its own expiry identifier. Importing it again counts only additional rounds. Conflicting histories are refused. Files are editable and unverified. The friendly cup is ungraded.
5. **Two explanations** is optional. Confirm the local requirements for consent and use of results before launching. Only students who choose to share a first prediction are assigned an explanation. The service randomly assigns in blocks of four, holds the group and correctness with the seat and matches the second response in the same room. No personal results or group totals appear on the projector. The lecturer sees combined participation counts while the comparison is open. Both explanations appear to everyone at close. The private dashboard and report include both groups only if each has five matched volunteers. Compare started and completed counts as well as correct answers among completers. A voluntary classroom comparison cannot establish a teaching effect.

The physical venue pilot is still pending. Rehearse launch, pop-up recovery, mixed devices, network interruption, tutorial imports, handwriting and the shared map with 20–30 people before a full lecture. Export work before upgrades and leave no live classes running. Reopen the course after deployment.

## Mission Control 2.0

### Try a class in five minutes

Open Live, create a room and show the separate projector window. Keep the dashboard on the lecturer device. Students can turn on Focus mode and jump to the task without losing a draft. Connection status, help, pause, timers and Leave remain available. Exit with the same button or press Escape outside the editor.

1. Start a pre-lecture check, interactive lecture or transfer check. Close it and open the private dashboard. From three responses, preview a branch and approve it or continue your original plan. Under 50% correct or at least 30% choosing a highlighted misconception suggests a prerequisite. From 50% to below 80% suggests a walkthrough. Otherwise try a stretch question.
2. In the private prerequisite map, inspect the supporting count for each objective. Guided results appear separately alongside the strongest available source of independent evidence, with application, concept check, coding poll and diagnostic evidence in that order. The semester teaching review keeps immediate and delayed comparisons separate. Export matched comparisons as CSV. Each group needs three responses. Prior responses are self-reported, repeat participation can count again and a change in responses cannot establish a teaching effect.
3. Try Student vs lecturer. Choose a template and parameter, preview the Python and ask the class to find distinct failing inputs. The server scores the same bounded rule. For a longer competition choose Coding Olympics and advance through prediction, debugging, optimisation and engineering. The server checks outputs. Each event awards up to 100 per crew. The divisor is the larger of the starting crew size and the number of event entries. The four results are revealed together. Individual outcomes may be apparent in a very small crew. These activities are ungraded.

### Build Shared Mars

Each rover previews Python locally and explicitly submits up to 40 commands. The server simulates the commands against the map frozen at the start of each of three shifts. One trip per seat, activity and shift counts, even after reconnecting. Invalid programs spend nothing. Set x to the column of the numbered plot using the remainder operator, or write a different route. Each trip starts with four ore plus any delivery, 16 power and no parts. Driving is free. Harvest terrain, stack panels, mines or factories and exchange two ore for six power with trade(team). Pick another crew numbered 1–4. At settlement the destination shares whole ore units across its starting crew, capped at eight per rover. Remainders and excess are spent. Cargo from the final shift is available to the next expedition in that room.

The shared 7 × 5 map persists through other activities. Students can build one layer in Week 1. In Weeks 2–7 six plots per week unlock a second layer, with five plots in the final group. In Weeks 8–14 five plots per week unlock the third. Check Grid coordinates for the limit on each plot. Higher stacks win each plot. A tie goes to the factory, then the mine, then the panel. The class map occupies 35 characters, with one character per plot. The lecturer's semester file combines room contributions using the same rule. Save and import that file to change computers. No student source code is sent by this activity. The exchange uses a fixed rate, so there are no pending offers to manage. Choose another activity to run class without the map.

### Practise for written exams

- [Find the first mistake](https://engg1001.sciget.org/?today=traceLab&week=8) in a rover's trace, then repair three checkpoints with line-specific feedback. Use a pen, finger, keyboard or paper. Only typed values are checked. Ink clears on leaving. Pip earns equipment through reading code and completing coding challenges in the same topic. All weeks remain accessible.
- In [Personal mock exam](https://engg1001.sciget.org/?today=mock), choose 60–180 minutes and weight topics from 0 to 3. Use the revision suggestions, or set weights yourself. Print the question sheet before starting. The timer uses the device clock and continues across reloads, sleep and class pauses. Each tab has its own session. Keep the original tab open until you record your marks. A lost tab or changed system clock can invalidate practice. Question variants, weights and the deadline are fixed at the start.
- Hand in before viewing the guide. Each topic has one prediction, one syntax and two reasoning marks, multiplied by its weight. For a paper-only answer, report whether the prediction was correct and tick the criteria you met. Acknowledge any written attempt with no marks. Skipped parts add no points and preserve earlier revision evidence. The objective report points to the next trace to try. This practice guide is unofficial. Timings, confidence and self-marks are for revision only.
- In [Engineering Sandbox](https://engg1001.sciget.org/?today=sandbox), calibrate a bridge, solar farm, traffic queue, spring, water tank or simulated bench sensor. Compare 41 samples against a reference, inspect a tick and edit the Python model. These are simplified teaching models with synthetic inputs.

### Before the first lecture

Open **Teach → Lecturer tools → Other activities and teaching guides** and select a week. Download the five-slide HTML deck, printable worksheet and solution guide separately. Only distribute the first two. Students can access the authoring tools, so separation protects against accidental projection and the material is unsuitable for assessment. Practice links open the selected week.

Download the venue rehearsal and run the pilot checklist with 20–30 participants, physical pens, mobile devices, a lecturer laptop, tutor and projector. The physical trial is still pending. Simulated seats do not establish campus Wi-Fi capacity or screen-reader compatibility. Export semester backups before changing versions and have students reopen the site between classes.

## Mars Academy

The [three starting choices](https://engg1001.sciget.org/) bring students back to their mission, the lecture or exam practice. The Today menu keeps the earlier activities available. Progress is private to the current browser unless exported. No accounts or Blackboard connection are needed.

### A first ten minutes
1. Choose [Explore Mars](https://engg1001.sciget.org/?today=world&week=1). Run the factory loop in the editor once. Each of three plots receives a different block. From **Builder guide**, load **Factory loop** to revisit those plots. Try replacing the loop with an autonomous rover class and meet the ten-part order. Python proposes up to 40 commands. A bad trip spends nothing. The four movement buttons also work by keyboard. Working on bare ground gives one ore.
2. Choose **Program W1**. Try any of five [careers](https://engg1001.sciget.org/?today=career&week=1). Each has a different simplified conversion model and a contract for every week. Example values are fictional. Four matching outputs fit a module. Its capacity is one plus the remainder after dividing the absolute sum by nine. Each installed module adds one unit per solar layer. The star tracker and inverter also improve mining and fabrication. From the manifest, finish another week or launch once all fourteen systems work.
3. In [Time Machine](https://engg1001.sciget.org/?today=time&week=1) predict the output, record the cell, change a number, then jump to the end. Each branch is a fresh Python execution with one scalar changed at the chosen step. A random program can diverge for other reasons. Rewinds compare event numbers and preserve the source.
4. Add a reflection to [My lecture notebook](https://engg1001.sciget.org/?today=notes&week=1). Week and semester Jupyter downloads include explanations, locally recorded lecture choices, completed designs, the latest mission draft and mistake counts. Cells open unexecuted. Read all drafts before running or sharing them.
5. Use [Exam Championship](https://engg1001.sciget.org/?today=cup&week=1) for a five-minute handwritten challenge. Transcription is optional. The printed prediction is checked exactly and the student awards three partial marks with the guide. Medals are for practice. The best score adds five XP per mark. A rematch changes the numbers and targets a missed criterion. The deadline runs while away and survives reload with saving enabled. A printed copy cannot enforce a timer.

### A semester with a class
- In **Teach → Lecturer tools → Other activities and teaching guides**, select the teaching week and choose **Preview another activity → Spacecraft**. The **Full lecture rehearsal** models each step of the selected sequence for 24–1,000 virtual students. Compare participation, a simulated outage and a guided retry. This uses a deterministic model on this device. Use a physical pilot to check networks, timing, accessibility and actual student needs. **Tutor training simulator** gives a fictional student's program, a diagnostic choice, an explanation exercise and model solutions for each week. The tutor judges their own free text.
- Students can enable **Follow the lecturer** in a room. A new stage returns them to Live from a mission, map or supported saved Today activity. It leaves exams, unsaved activities and running Python alone. Following never runs or shares code. Leave the room to reset it.
- During each lecture, launch **Build the spacecraft** from **Classroom campaign**. Each student can submit one design for that week's system. Weekly designs stay on their own device. The room verifies numeric results, keeps the strongest capacity per module, and awards a district contribution. In week 14 students can select and repair any missing module. Launch requires all fourteen and uses 50 km per capacity point plus 25 km per battery point and 10 km per dock point. Keep the lecturer connected. Export the semester record after class and restore it before opening a new room on another device. Carry-over uses the lecturer's browser.
- In **Engineering Disaster Day**, seats cycle between four crews. Each crew needs half its initial online seats rounded up. A missed target increases the next shift's demand for everyone, plus the missed count up to eight for the affected crew. Each student can contribute once per shift. Advance from grid power to water and food, then review the shortfalls.
- In **Student challenges**, students open the [creator](https://engg1001.sciget.org/?today=creator), choose two operations, test their solution locally and offer the design with consent. The host reviews up to 12 pending templates on the private dashboard. Publishing one opens it to the class and drops the others. The remote and laptop block closing while offers await review. Participants can withdraw before selection. Five offers per seat per activity. Only numeric templates and results cross the connection. No submitted Python is run by another participant. Like the other games, results can be reproduced without writing Python and are unsuitable for marks.
- Pace suggestions use grouped responses in the private dashboard. The lecturer decides whether to act. **Tutor → Semester analytics → Concept trends** compares initial, follow-up and eligible delayed checks. Each sample needs at least three responses. Daily follow-up rates below 70% spanning at least seven days flag a topic to revisit. A day at or above 70% resets that flag. Group membership can change. These results describe responses and do not show a causal teaching effect.

## Teaching a class

[Today](https://engg1001.sciget.org/?today=home&week=8) follows the proposed semester timetable. Choose a week to see the lectures, applied class, practical, quiz and proposed assignment milestones. Confirm dates with the teaching team. For example, Week 8 teaches NumPy while Quiz 6 checks files and dictionaries. Open **Tutor → Applied class toolkit** for a printable briefing with a prediction, common mistake, pair task, worked answers and exit ticket. Keep answers on a private screen.

A first session can start with [Week 5 list references](https://engg1001.sciget.org/?today=memory&week=5). Predict what changes when the crew updates its fuel. Run the cell, step through the bindings and compare a copied list with two names for the same list. Change the slice and run again. The five Memory Playground examples include calls, objects and NumPy views. Object numbers are local to one trace. Matching array buffers show a shared backing allocation, which can include disjoint slices.

- In the [Engineering Sandbox](https://engg1001.sciget.org/?today=sandbox), vary the inputs to a bridge, solar array, traffic queue or spring. Edit a Python rule and compare 41 time steps with the reference plot and numeric table. These are toy models for coding practice.
- In [Assignment Detective](https://engg1001.sciget.org/?today=assignment&week=5), identify a failing test in a fictional brief and implement a repair. [AI Reality Check](https://engg1001.sciget.org/?today=ai&week=7) uses 14 deliberately faulty, prewritten suggestions. Both activities use local Python. Never paste an assessment or personal data. Check the rules for each actual assignment with the teaching team.
- In [Exam Arena](https://engg1001.sciget.org/?today=arena&week=9), print a blank paper, predict output, explain a defect and write a solution. Hand in the transcription before viewing examples. Test it separately and give yourself credit for reasoning as well as syntax. The five practice marks are unofficial.
- A first verified repair, AI exercise or changed simulation earns 20 XP. Today builds one Mars district per week from mission passes, repairs, capstone achievements or classroom contributions. Complete the 14 districts to launch in **My original settlement**. The new engineering flight tracks its own 14 systems. In the Week 14 classroom flight, repairing an earlier system earns the district for that system’s week. Student progress is personal to the browser or an exported backup.

### Live activities

In [Live](https://engg1001.sciget.org/?live=1&week=5) create a room, open the separate projector and choose an activity. Run a small rehearsal first. The three activities can also be added to a lecture plan.

1. **Interactive lecture slides.** Ask for a prediction, reveal and run an editable example, then open a second prediction. The private misconception radar needs three responses. It suggests a trace if at least 30% chose a known distractor, a guided example below 70% correct, or an extension. These are prompts for a discussion. Launching the example in Code along replaces the poll. Only aggregate counts from revealed polls of three or more enter the lecturer’s semester history. Live choices stay with that seat until the student enters another campaign activity or the room ends. A student’s [personal replay](https://engg1001.sciget.org/?today=review&week=5) uses their own locally saved choices after reveal, with optional practice and lecturer recordings. [Solo slides](https://engg1001.sciget.org/?today=slides&week=5) work without a room.
2. **Python Escape Lab.** Teams of three have five minutes to combine private Python clues and open three successive locks. Rotate the solver. After 45 seconds at a door, request missing clues to continue alone or with an absent teammate. Pausing freezes the countdown. The server stops accepting answers at the deadline. The lecturer closes the activity to show the city.
3. **Code Battles.** Challenge a classmate in the room using a six-digit invitation. Test a solution and submit the four numeric results. The first correct submission wins the pairing. Results can be reproduced without Python, so use this for practice only. Sharing a solution is optional and off by default. At most 260 plain ASCII characters are held in the temporary room and shown as text only to the opponent once both finish. Either player can leave an unfinished pairing. This removes any pending comparison and resets sharing. Closing or replacing the activity removes the pair data from the live room. Read any shared code before using it.

One contribution per seat, week and room counts towards shared Mars construction. A completed prediction pair counts regardless of accuracy. An accepted lock counts for the person who entered the code, so share the turns. A correct battle result also counts. Closing shows the class skyline. Carry it across classes using the lecturer’s semester browser or its exported backup. Export the semester before changing machines. The site has no accounts, Blackboard connection or automatic grading.

## Week 8 to Week 14 · Mars Engineering Capstone

Open the [capstone](https://engg1001.sciget.org/?today=capstone&week=8) in Today. Build one Python system per week and launch the rescue in Week 14. Each cell has a mission input and a second behavioural check. Synthetic light, energy, oxygen and travel assumptions are for practice. Change the Week 10 array or redraw the Week 13 storm sample to compare rescue plans.

| Week | Build | Output to the next system |
| --- | --- | --- |
| 8 | Decode CSV telemetry | Light readings |
| 9 | Remove readings outside 0–100% with NumPy | Ordered readings including repeats |
| 10 | Model the solar array | Whole kWh |
| 11 | Budget oxygen use | Hours available |
| 12 | Deploy two independent Rover objects | Remaining hours for each vehicle |
| 13 | Simulate 40 reproducible dust storm delays | Number of successful returns |
| 14 | Find the fastest safe route | Animated return or shelter decision |

Students can join in any week. The flight log distinguishes their verified numbers from supplied checkpoints. A changed design replaces incompatible outputs with checkpoints until rechecked. Drafts and earned XP remain. Earlier code never runs automatically. Each verified stage earns 40 XP once. Download a stage as Python or use the Jupyter portfolio for the project drafts. Inspect any restored code before running it.

## Four ways to practise in Today

- [Beginner mode](https://engg1001.sciget.org/?today=beginner&week=1) walks through one line at a time. Returning students can hide the hints or repeat the walkthrough.
- [Python Detective](https://engg1001.sciget.org/?today=detective&week=5) presents 14 surprising results. Run a second experiment to distinguish three explanations. Each solved case earns 15 XP once.
- [Exam Simulator Pro](https://engg1001.sciget.org/?today=written&week=9) starts with a blank printable question. Write on paper, transcribe exactly, then explicitly test a working copy. Compare the original with a worked answer, an example and a boundary test. The three self-assessment criteria are unofficial practice only. Save a comparison before clearing the answer.
- [Weekly revision](https://engg1001.sciget.org/?today=weekly&week=8) uses unresolved error categories and due topics through the selected week. The route and up to three completed stops are saved for the selected teaching week until the next Monday. Use the same device or restore a private progress backup.

## Live challenges and lecturer practice

In [Live](https://engg1001.sciget.org/?live=1) create a room, set the week and open **Classroom campaign**. Close each activity to settle it. Use the dedicated projector window. Current clients should reload before the first class after an update.

- **Beat the Lecturer** lets the lecturer choose a flawed implementation and parameter. Students can probe the function locally, then lock one counterexample and expected output. Each distinct failing input helps the class reach its target. The reveal highlights the smallest reported example with up to five rover names.
- **Explain to Win** awards two crew points for identifying the correct explanation and one for predicting the exact printed output. Four challenge crews rotate by seat number. Crew totals appear on close. Larger crews can earn more points. In small groups these totals can reveal an individual's score.
- **Classroom Boss** combines 14 shields against one dust storm. Each repair sends six numbers for server checks. The goal is 55% of students online at launch, rounded up, with a minimum of one. The best result for each week carries across rooms through the lecturer's semester record. Repeating a week cannot lower its best score.
- **Learning transfer check** asks a familiar question, then a different application of the same idea. The first answer stays hidden until the second closes. The dashboard and semester report compare the same seats across both stages with at least three paired responses. A common wrong answer is flagged only from three matching selections. Repeated exposures, task difficulty and participation can affect the comparison. All games are ungraded.

In **Teach → Lecturer tools → Other activities and teaching guides**, choose a week and open **Simulated classroom**. Rehearse the stages of a coding rally with a separate practice question and 12, 24 or 60 virtual students. Disconnect a quarter, discuss the first ballot, reconnect and resolve help requests. This private exercise opens no room and writes no semester data. Still rehearse with real students and devices on campus Wi-Fi.

In **Teach → Lecturer tools → Results and backup → Semester analytics and backup**, download or print a study sheet for the latest lecture. It includes a separate worked example with explanations and practice links without student names or private drafts. For each teaching week, the application result takes priority over the coding poll, then the most advanced concept check, then the weakest pre-lecture question. Only groups of three or more count. The lowest of these results below 70% correct generates a suggested recovery lesson. Below 50%, a trace and visual explanation precede the explanation game and retry. The lecturer starts it explicitly. Export a semester backup before switching devices.

## Starting from Today

**Play and learn**, **Join today’s class** and **Prepare for exams** are the three starting points. The Today selector opens individual activities. On a shared device, export your work, clear your progress and sign out of the room before leaving.

- [Drive through Candor Valley](https://engg1001.sciget.org/?today=valley) using the map, arrows, WASD or direction buttons. Drive to a numbered outpost to open that mission. Follow a signal and predict the printed result to earn one of three paint finishes. Write a Python list of moves for the scout. Reaching an outpost earns an antenna. A successful detour earns gold fins. Routes are checked against the 24 by 12 map and a maximum of 60 steps.
- [Visual explanations](https://engg1001.sciget.org/?today=visual) cover arrays, loops, shared list references, object state and model residuals. Change the input, predict, trace and replay. After an unsuccessful mission the private coach uses the failed check or Python exception to reveal clues one at a time.
- [My revision journey](https://engg1001.sciget.org/?today=journey) orders sessions using local results and exam dates. [Seven-day check](https://engg1001.sciget.org/?today=follow) records first responses before and after explanation, then opens a fresh task seven calendar days later. Use the same browser or restore your own backup.

## Teaching a live class

Choose a week in **Live → Round mission**. Between rounds, expand **Classroom campaign**. Keep the dashboard private and project only the dedicated display window. Invitees can start a practice room without an account.

- **Settlement league** gives four clubs three shifts. Each submitted Python allocation affects the club’s average outcome. Spare water and power carry over, with credit for deliveries and a penalty for missing power. **Debugging outbreak** spreads unresolved bugs between shifts. Repairs needed per sector scale with attendance at launch, with one fix per twelve connected students rounded up. **Championship final** combines selection, arrays and objects. In the outbreak and final, points scale with distinct club members who solve each shift. A quarter of attendance at launch, rounded up, earns full participation points. The final awards up to 100 per shift. Outbreak awards up to 80 and gives each contributing club an extra 20 for clearing all infected sectors together. Club membership is chosen locally and fixed by the first accepted entry per room. Best results per week plus one final carry across rooms through the lecturer’s semester record. Equal leaders share trophies. The server checks numeric outputs. Anyone can copy outputs or switch devices. Keep all scores for practice.
- **Exam blackout** pauses new Python calls in a connected student tab. Students predict, trace and write privately, see a worked example, then make a fresh prediction. Only the prediction is transmitted. Other tabs and devices are outside this practice control. **Seven-day class check** accepts a fresh prediction and offers students with a completed pair at least a week old the choice to include the two earlier outcomes. Use the same topic and browser. The three prompts are reserved for this sequence. Seeing the delayed question early or watching its reveal without attempting it excludes the topic from later matched reports on this device. Earlier outcomes are self-reported. The service keeps the current seat’s hit flags for the activity and aggregates matched results. The private dashboard and semester review compare groups of at least three. These are descriptive changes in responses. They do not establish a teaching effect. After closing an activity, check the private dashboard for optional instant feedback before moving on.
- After a rally, use the dashboard’s most common reported issue to launch a **Live visual explanation** or a new prediction. Tutors can claim a raised hand. If Python stops before running the checks, choose the check you were trying to reach. A student with a failed or interrupted check can paste a redacted excerpt of up to 1,200 UTF-8 bytes in Live and consent to one transfer to that assigned tutor. The service sends the check number and excerpt only to that tutor, without storing the text or resending it after reconnect. The tutor can see the assigned rover name. Withdraw sends a removal request. The tutor view also clears excerpts on resolution, disconnection, pause or after two minutes. Anyone who already read one could have copied it.
- **Record a lecture** on the private dashboard collects published Code along revisions, explanation text, added notes, built-in polls after reveal and checkpoints. Leave out names, secrets and student code. After ending class, download or discard the JSON recording in the Live lobby before reloading or leaving the device. [Lecture replay](https://engg1001.sciget.org/?today=playback) displays it as text and pauses for answers. No audio, video, rosters, votes or custom mission keys are captured.
- Students can allow reuse when submitting a challenge. Review the question, answer and explanation before saving it for future classes. The **Approved challenge library** is stored separately on the lecturer’s device. Export or import a library of up to 32 items. Check reuse permission on import. Remove items or clear the library on a shared computer.

### Rehearsal

Run a 20–30 student trial with the actual projector, tutor device, laptops and phones. Open the private **Venue checklist** panel, enter the expected headcount and save the report before ending. Time to first error-free live run is measured from the current connection, including teaching and thinking time. The median and 90th percentile require three current student connections. A reconnect resets this measurement. Also check offline practice, text size at the back, raised hands, tutor withdrawal, keyboard access, a blackout reveal and the immediate feedback totals. Keep a paper fallback available. The local hall script accepts 24, 800 or 1000 simulated students and runs only on loopback. It does not measure the venue network or a thousand Python installations.

## A first session with live practice and a gallery

1. Open [Week 8](https://engg1001.sciget.org/?week=8), choose **Teach** and start the lecture. Share the separate projector. In Live → Classroom campaign choose an activity between rounds. The same activities can be put in a weekly plan. Keep the lecturer dashboard private.
2. Run a coding rally. In the coding phase the student's answer and attempts choose a private suggested challenge. A missed prediction or unsuccessful run offers a worked trace. Passing opens a harder prediction. Switch at any time or choose Catch up in 60 seconds. Everyone has the same scored mission. Student programs stay in their own browser.
3. After coding choose the dashboard's prediction button. With three or more opt-in reports of a shared error, Misconception detective offers a related, prewritten example. Otherwise it uses the current topic. Discuss the prediction before revealing. Only groups of three or more get a breakdown.
4. Launch Solution gallery. Students paste their own short excerpt, remove personal information and explicitly consent each time. The lecturer can approve or decline in the private dashboard. Withdrawals and removals are possible before voting. Select two to six entries. Open voting to show only approved text. Students vote once for readability and creativity and cannot vote for their own entry. Totals appear after closing with at least three ballots. A small group may infer choices. The app never executes shared text. Others can copy displayed examples. Each seat may submit up to five times, including withdrawn entries. At most ten excerpts can await review, each up to 20 lines and 1,200 UTF-8 bytes. The live service clears the gallery when the lecturer moves to the next activity or ends the room.
5. Close Weekly feedback to record the class ratings for clarity, pace and confidence. The lecturer sees averages only from three replies. Semester analytics combines the replies by week, including repeat visitors. It does not count unique students. Students can open [their recap](https://engg1001.sciget.org/?today=recap) after a rally for three local suggestions based on a missed vote, attempts and paper practice.

### Multiplayer activities

- **Split signal** assigns neighbours by seat number. Find someone with your channel and read out the five sensor values. The pilot sends only the computed list. Swap roles on the next stage. A pilot without a partner can request the readings. No microphone or chat is required.
- **Python Battle Royale** runs three waves. Every accepted repair adds a crew point. Failed attempts can use a worked first value and retry with full credit. All crews stay in play. The final scoreboard uses raw contributions, so crew size matters.
- **Build Mars together** uses a four-height Python list. Spend the exact floor budget, meet the solar constraint and inspect the design before publishing. The lecturer display draws the shared city from the sum of all builds in each of 16 districts. Heights are logarithmic to fit large classes.
- **Code Golf** accepts only a short arithmetic expression. The server parses it without Python and checks the 13 integer inputs from 0 through 12. Operations rank first, non-space characters second, submission order last. Compare readability separately.
- **Semester rescue** opens all 14 stations in one room. A passing set of Python outputs repairs each station for the whole room. A participant can contribute to multiple stations. A class can finish even with small numbers. Numeric answers are suitable for practice only.

### Independent practice

The [interactive textbook](https://engg1001.sciget.org/?today=book&week=8) offers a prediction, line explanations and a separate executable experiment for each week. In [Python to paper](https://engg1001.sciget.org/?today=paper&week=8), pass a sample call, then self-mark the written answer. [Compare the results](https://engg1001.sciget.org/?today=transfer) and try a second paper question with changed inputs. A later successful Python run needs another paper check. These pairings compare work on one device. They cannot prove independent understanding or predict a grade.

[Engineering data](https://engg1001.sciget.org/?today=datasets) includes small offline extracts of R datasets, verified against [Rdatasets](https://vincentarelbundock.github.io/Rdatasets/datasets.html). The first twelve observations cover [signal smoothing](https://stat.ethz.ch/R-manual/R-devel/library/datasets/html/lh.html), [river flow](https://stat.ethz.ch/R-manual/R-devel/library/datasets/html/Nile.html), [stopping distance](https://stat.ethz.ch/R-manual/R-devel/library/datasets/html/cars.html), and [solar readings and ozone](https://stat.ethz.ch/R-manual/R-devel/library/datasets/html/airquality.html). These are programming examples. Gaps are preserved. [My portfolio](https://engg1001.sciget.org/?today=showcase) downloads an unexecuted Jupyter notebook with a skills table and personal drafts. Review it for private information before sharing.

### Running from a tablet

Use the private lecturer dashboard to download a Lecturer remote key. Open [the remote](https://engg1001.sciget.org/?remote=1) on the tablet and select the file. Keep the main lecturer tab open. The tablet requests pause or resume, campaign stage changes, scored round transitions and the next step of a loaded plan. Keep the main tab for manual launches, special activity controls and ending class. Only the main screen holds roster and moderation data. Revoke the key from the dashboard, including during a pause.

In Venue checklist enter the expected attendance. While it is open the dashboard samples service health on updates and tracks peak online count, peak slow connections and the first observed Python startup. Use a real 20–30 student rehearsal before a full class. Record back-row scanning, touch, keyboard, zoom, pen and screen-reader checks on real devices. Synthetic sessions do not establish campus network capacity.

Student storage v14 and semester storage v12 read older keys while preserving their prior contents on normal upgrade. Export both before switching devices or rolling back. Earlier releases cannot see newly earned progress or open plans with new activities. When returning from a rollback, reopen the course. It compares the previous release’s saved fields with local fingerprints of the last import. New and changed drafts, accomplishments, sessions and plans carry forward. If both versions edited the same draft or plan, the edit made during rollback takes precedence. Keep both backups for conflicting edits. Explicit clear, replacement and opt-out remove or disable prior records.

## Teach with Lecturer Autopilot

1. Before class, use [Check my device](https://engg1001.sciget.org/?today=ready) and download the Python packages. The three timed service requests check reachability. Join a rehearsal room on the lecture Wi-Fi to check real updates. In Live, students' devices warm Python automatically unless low bandwidth mode is active. A visible-tab heartbeat over 1.8 seconds or a reconnect flags the link until the next good probe. The lecturer sees counts and a suggested response to technical problems.
2. Choose **Teach → Week 8 → Start lecture**. To practise the crew challenge and paper task, use **Lecturer tools → Other activities and teaching guides → Preview another activity → Lecture with a game**.
3. Project the separate display. Set the lecture length in Live. Close the diagnostic and look for an extra trace when any question is below 70% correct from at least three responses. After coding, the trigger is fewer than 60% of at least three active students solving the round. The private coding heatmap compares unresolved checks with the number of students who ran code. For checks missed by at least three people it also groups them by attempt count. With ten minutes left, Autopilot suggests keeping time for paper. With four left, it offers the exit ticket. Every change needs a lecturer click.
4. In the **private lecturer dashboard**, open **Tutor co-hosts** and download a different invitation for each tutor. Send files privately. On a separate device open **Live → Tutor desk** and load the file. Up to eight tutors can moderate questions and claim or resolve raised hands. A tutor cannot advance a round or see student results. Revoke a lost invitation immediately. A replacement disconnects the previous device for that slot. All keys expire with the room.
5. Under **Classroom campaign**, use **Rover Defence** to allocate shield power, **Mystery Mission** to diagnose a sensor, or **Engineering Hackathon** to balance output against reliability. In **Python Auction**, settle sealed bids before coding with the purchased functions. Each team spends the whole-number mean bids from its members, up to 30 credits. In **Code Court**, crews nominate a program and a test case before everyone votes on correctness and short-circuit behaviour. Close to reveal scores.
6. Crews follow seat order within a room. Scores average final entries. The cooperative target is 65% of online students at launch, rounded up, with a minimum of one. Contributing to either stage counts once. Conditions vary by launch and affect the power budget in Defence and Hackathon. Participants present for a successful reveal earn a weekly supply drop. In small crews, visible choices and scores can identify a participant. This is ungraded practice.

The same tab restores the lecturer's position and clock and the most recent active campaign editor on reload where session storage is available. Recovered code waits for an explicit click. Download earlier copies and recordings before leaving or reloading. An interrupted connection retains pending actions in memory for retry in the matching phase. Refreshing the page drops unacknowledged actions. Check for a receipt.

## Practise between classes

- In [Worked examples](https://engg1001.sciget.org/?today=examples&week=8), choose an output, try an alternative and switch between diagrams, engineering analogies and numbers. The first prediction for each opened problem goes into the local misconception history.
- [Python to paper](https://engg1001.sciget.org/?today=paper&week=8) keeps one prompt across four stages. Run a test, remove execution, remove word completion, then write from scratch on paper. Return to the previous stage to recover its draft. Mark syntax separately from reasoning using the unofficial practice guide.
- Enter confirmed dates in the [revision planner](https://engg1001.sciget.org/?today=revision). The local calendar orders topics using recall, prediction errors and paper marks. Adjust dates to your own timetable.
- [Explore Mars in 3D](https://engg1001.sciget.org/?today=survey) with arrows, buttons or a weekly destination. Edit the vehicle and habitats, earn one card per week through a mission, paper self-check or cooperative quest, unlock three companions at 1, 4 and 8 cards, and launch graduation at 14. Reduced motion jumps to the destination.

## Start with Today

[Today](https://engg1001.sciget.org/) suggests the active room, an unfinished mock or the next mission. Choose the teaching week to see its guide and scheduled quiz. The default follows unfinished missions on this device. Students can jump straight to any topic. The weekly lights on Aurora Base follow mission completion.

- [Five-minute check-in](https://engg1001.sciget.org/?today=daily) asks for an exact Python prediction and confidence. The first committed prediction per topic per local day sets the next interval. An incorrect answer returns tomorrow. Confident misses trigger another explanation. My evidence separates first-attempt predictions from self-marked work. It cannot verify independence or predict an exam grade.
- [Be the marker](https://engg1001.sciget.org/?today=marker) gives a sample response and three criteria. [Personal mock](https://engg1001.sciget.org/?today=mock) prioritises missed or overdue topics within the chosen syllabus. Allow five minutes per topic. The deadline, answers and unfinished self-marks stay in this tab until you record your marks or discard the paper. Restoring solo progress keeps the current paper. Clearing work removes it. After hand-in, credit syntax and two reasoning steps separately, then optionally run the written code on one example. The guides are for practice only.
- In Mission, choose an executable line and **Run to line**. Pick a variable and replay with a new number, quoted string, Boolean or null. The replay reruns from the beginning, so input, randomness and side effects can differ. The source, XP and live score stay unchanged. A replay stops at 200 events.
- [NumPy playground](https://engg1001.sciget.org/?today=matrix) compares predictions to the shipped NumPy runtime. [Algorithm race](https://engg1001.sciget.org/?today=race) uses comparisons as the clock. [Program two robots](https://engg1001.sciget.org/?today=robots) draws both instances from the positions returned by Python.
- [Engineering projects](https://engg1001.sciget.org/?today=projects) covers synthetic MRI segmentation, basin inflow, battery filtering, vehicle control, air quality and regression testing. Download a CSV, run the normal shift and trigger a surprise incident. The same code must cope with missing data and tighter constraints. The simulated data and models are teaching examples only.
- [Mars Tycoon](https://engg1001.sciget.org/?today=tycoon) uses six Python decisions per shift. Test a plan, inspect the outcome, then commit. With saving enabled the settlement persists locally. An invalid plan spends nothing.

## Run a classroom campaign

Create a [Live room](https://engg1001.sciget.org/?live=1), open the separate display and keep the controls on a private screen. Choose the week under Round mission, then **Classroom campaign**. Each activity can also be placed in a weekly plan. Launch between scored rounds. Close or finish before changing activities. A different launch replaces the current activity.

1. **Pre-lecture check** asks three output questions. Only participation is attached to a seat. The server stores aggregate counts. The private dashboard shows percentages from three submissions. The weakest question selects a concrete example below 50%, a rule below 75% or an extension. Close to share an explanation. Tutor flags a recurring topic when a question falls below 70% in two different sessions. Small groups and changing totals can reveal a choice.
2. **Code along** publishes lecturer Python on demand or while typing. Students can fork and edit a private copy. Published changes leave the fork alone. Use **Record a coding replay** to capture code revisions and insert checkpoints with an expected printed result. The private **Your last copies** panel retains the recording and students’ own code through activity changes in this room. Download before leaving or reloading. In [Coding replay](https://engg1001.sciget.org/?today=recording), open the local JSON and press Play. Playback pauses for an edit and checks printed output. Recordings contain the expected output and code only, with timings and prompts. There is no camera or audio capture. Use trusted code. A fresh Python worker can still call browser APIs.
3. **Break My Code** ranks the first five correct counterexamples. **Rover Olympics** awards four medals per weekly challenge. The scoring rules show how distance, squared speeds, outages and speed diversity affect each score. Diversity is a proxy for creativity. Earlier submissions win ties. Rankings appear only after close.
4. **Code Trading** accepts one arithmetic expression per student at a time. A declined offer can be revised. Up to twelve offers may await review. Review pending tools on the private dashboard. Share up to ten per activity. Students can add approved functions to a private editor, test and download a Python file. Review expressions for errors, including division by zero.
5. **Mission Relay** has three legs. Sensors recover missing readings. Modelling transforms the first accepted list using the week's topic. Flight control constrains that output. Each student gets a suggested team and can help on any leg. Pass the first valid list to the next team. Close to power the station. Tutor remembers completed stations in the semester backup. In week 14 those stations increase launch capacity and **every online student** must contribute a valid result on at least one leg before liftoff. Anyone stuck can contribute on the current leg. Use the private dashboard to identify rovers still to contribute. Have disconnected students rejoin before closing. The server validates numeric results, which cannot prove authorship or that Python was used.

Tutor → **Tutorial sheets and solutions** generates matching printable worksheets and separate private guides for the last one to three topics. Use the same week and set number. The lecturer’s semester record stays on the device. Export it before moving computers. No Blackboard connection, student accounts or grade transfer are involved.

## Teach with Homeward

Open [Teach](https://engg1001.sciget.org/?teach=present), select a week and start the lecture. Choose **Present in this tab** for one screen or share the separate Code Rover display with the room QR code. Keep the lecturer desk private. **Course links** provides direct links to weekly lessons and practice activities. Refresh old tabs after a release.

1. Ask students to select **Low bandwidth** before joining if lecture Wi-Fi is slow. The room shows how many students have Python ready, loading, deferred or needing attention. The lecturer can also slow room updates and defer downloads. A later Run still requires the Python files. Use **Pause class**, **Switch to paper** and **Resume class** to preserve the remaining coding time. Room expiry continues throughout a pause.
2. In the lobby or after a round, set the week and open **Voyage activities**. Launch **Crew decision**. Students may change their choice until you close the poll. Closing shows totals even with one response. This also applies to Voyage concept checks and student puzzles. The winning route changes inputs for the next chapter, including in a later room from the same lecturer browser. A tie takes the first route. A semester backup carries these decisions to another device.
3. Try **Build a rover**. Each group of up to four starts with different systems. Test locally and fit each working part. Students can cover missing teammates. **Algorithm showdown** compares policies on the same three hidden streams. One entry per student, with the streams and a five-place replay revealed at close. The server checks numerical results. These activities are ungraded.
4. Use **Concept check**. The private dashboard suggests an activity if at least 30% of three or more respondents choose a particular distractor. Confirm reasoning with students. Close the poll, discuss, then use **Follow-up check**. Choose the original topic again with **Delayed check** at least seven Brisbane calendar days later. **Teach → Lecturer tools → Results and backup → Semester analytics and backup** shows aggregate attempts, possibly from different groups. Repeated responses count again. Download the latest lecture or semester recap with individual practice links. Export the semester backup before leaving a shared PC.
5. **Write a student challenge** accepts two short puzzles per student with up to 12 awaiting moderation. Inspect the wording, three choices, answer and explanation privately. Dismiss or approve and launch. Closing reveals vote counts even for one response. Participants can then rate the puzzle. The average appears after three ratings. Small groups can infer others’ choices. Keep personal details out.
6. Finish with **Return to Earth**. Distribute the 13 topics across the room. Everyone sees the repair list. One correct result per topic launches the ship. Students can help elsewhere once their own system is online. The solo rehearsal is in Voyage.

The activity menu in **Voyage** also includes a first program, interactive memory diagrams backed by executable Python, local retries from prior mission errors, a personalised 15-minute catch-up and Code to paper. Practice moves from highlighted code and optional header completion to plain text with a test, then writing without execution. The paper camera keeps a photo only in the open view. Crop to isolated dark digits on a light background. Optional digit recognition uses generated examples on your device. Your working notes stay in this view. Correct any guess before comparing. This does not transcribe or mark a handwritten program. The worked guides are unofficial.

Six engineering labs accept different valid Python designs. Use the time slider and text values to examine a structural span, solar system, traffic signals, synthetic brain volume, stormwater basin or autonomous rover. The scan is invented. Download the NIfTI file and load it in Neurodesk NiiMath. These simplified teaching models have no clinical or operational use.

### Pilot and recovery

Open **Live → Lecturer dashboard → Venue checklist**. Enter expected numbers, record the observed checks and export the report. Test a back-row scan, an actual screen reader, keyboard at high zoom, touch and pen, a room reconnect, offline practice and paper fallback in the venue. Keep the student sheets printed before the session. A fully disconnected room cannot receive a new pause command.

A student reconnects under the same tab key. Outstanding votes, answers, checks and numerical Voyage contributions retry only if missing from the same active phase. Drafts and moderation actions are never replayed automatically. Reopen an interrupted lecturer session with its private recovery file. Save a backup before closing. Inactive rooms and their results leave the live service after three hours.

Every 15 minutes the scheduled Worker checks the course shell, Python WebAssembly asset and Durable Object storage. The private pilot panel reads [service health](https://engg1001.sciget.org/api/health). A sample older than 45 minutes is overdue. The monitor stores just the latest timestamp and results, with no room or student details. Errors fail the scheduled run. There are no external notifications. Test on a staged Worker with `--test-scheduled` and request `/__scheduled`, then check `/api/health`. The lecture deck is a separate online download. Save a copy before going offline.

## Start a Mission Control lecture

For a first session, open [Mars](https://engg1001.sciget.org/?mars=colony&week=1) and try the landing. Ask students what the units of speed should be. After a successful run, the landing pad lights up. The class colony and each student's private colony have independent progress.

1. In **Teach → Lecturer tools → Schedule and project settings**, choose a local start time and the contributions needed per station. The initial goal is five. Set it to one for a rehearsal. A project step uses the discipline selected here. Scheduling keeps any earlier plan for that week.
2. Choose **Lecturer tools → Start without projector** to open a room and run step one. Alternatively, **Teach → Lecturer tools → Create or manage a class → Start planned lecture** opens the closest scheduled event, allowing for one that started up to three hours ago. With no scheduled event it uses the saved plan for the selected teaching week, or the standard 50-minute lecture if there is no saved plan. Scheduling never opens a room unattended. Save the lecturer key and move **Open projector window** to the audience screen.
3. Advance with the named **Step** button. During a coding rally use the usual reveal and finish controls, then resume the sequence. In a regular room use **Load weekly plan** or **Run a Mars event** between rounds. The goal applies to every colony building. Use the same goal through the semester for a consistent display.
4. Students choose **Open in Mars**, work on the cell and explicitly submit their numerical result. A correct contribution counts once per room, seat and week, even after retries or another activity that week. The service checks the numbers. It cannot certify how they were produced. Use these games only for practice.
5. **Lecturer dashboard** shows a private tutor queue, longest wait first. Set a tutor number and assign the next student. Their rover sees the number. Resolve requests after helping. Students can withdraw and a successful run clears the request. The queue shows the first 25 pending requests. Tutor numbers are local coordination labels.
6. **Please explain again** tells the lecturer how many connected students want another explanation, starting with the first request. Tap again to withdraw. **Coding settings** appears during live coding. Students can opt in to send the error category of a failed run. The dashboard shows a category after three matching reports. Neither view lists who sent the signal. Small groups and timing can reveal choices.
7. In **Teach → Lecturer tools → Results and backup → Semester analytics and backup**, export after teaching. Use the same browser for the next session or restore that JSON file first. **New semester** clears the saved plans and totals after confirmation. Room keys, names, individual results, free text and shared code stay out of the file. A second tab editing another week preserves the existing records. The latest snapshot replaces the previous one for each room. Ending a class also finishes a revealed coding round and sends the final summary to the connected lecturer. Only completed weekly ballots with at least three votes count. Repeat participation across rounds counts again.
8. The Live and projector banners carry the class colony and pennants into new rooms. Each device holds one cohort. On a shared lectern, take your backup and choose **New semester** before leaving. Launching a new activity ends the previous event. Close race entries before advancing to award pennants and show the winning replay.

### Games and learning activities

- [Rover racing](https://engg1001.sciget.org/?mars=race) and [Energy golf](https://engg1001.sciget.org/?mars=golf) run a Python controller on three eight-sector tracks. In class the server draws new tracks for each event and publishes the best cost per rover. **Close entries and replay leader** locks submissions and reveals the fastest numerical speeds. The leaderboard resets for each event. Solo practice keeps a personal ghost for the same course.
- **Weekly tournament** assigns arriving seats in turn to Meteor, Comet, Pulsar and Nova for that room. With at least three finishers, the clubs with the best cost each get one pennant. Each club can earn up to two per week, one per event type, across any number of rooms and retries. The lecturer backup carries club awards across weeks. No student account or persistent team identity is needed.
- [Station escape](https://engg1001.sciget.org/?mars=escape) has three sequential locks. Live groups of up to four consecutive seats get different puzzle inputs. The solver passes the next lock to a connected squadmate for up to 75 seconds. After that anyone can continue. A lone connected student can continue immediately. [Disasters](https://engg1001.sciget.org/?mars=storm) generate fresh supply problems with damaged sensors, eclipses and surges in demand. Live drafts remain separate from solo work. Copy your last live draft in Mars before opening the next event or closing this tab.
- [Projects](https://engg1001.sciget.org/?mars=project) cover a synthetic scan, traffic loads, solar dispatch, vehicle speeds, flooding and robot navigation. All six use a common sequence transformation and threshold exercise with invented data. Each first success earns 25 XP. Try the moon or **Listen to the sky** in the station log. Additional landscapes unlock after three and seven stations. Music is optional and animations respect reduced motion.
- **Visualise** connects Python names to shared objects at each step. **Explain my mistake** compares a failed run with a small example and gives a written clue. In [AI code review](https://engg1001.sciget.org/?learn=audit), explain a faulty suggestion, repair it, then compare two algorithms.
- In [Handwritten simulator](https://engg1001.sciget.org/?learn=ink) write using a pen, touch, mouse, keyboard or paper. Reveal the rubric in two stages. Only the self-assessed total is saved. On **Map** the knowledge map prioritises spaced recall after 1, 2, 4, 8, 16 and then 28 days. A miss resets the interval to tomorrow. A topic counts towards exam practice coverage after a passed mission and correct recall on separate days, until it becomes due again. This is an informal study aid.
- **Map → Download portfolio** exports solo Python drafts to an unexecuted Jupyter notebook. Store the notebook privately. Complete 14 weekly missions or 14 colony chapters for a printable practice certificate. Version 5 progress reads earlier device records and version 2, 3 and 4 backup files. Normal migration keeps the old copy. Opting out, replacing or clearing work also removes prior copies. Old browser tabs cannot overwrite the new record. Reload older tabs before editing.

## Plan a class

Start with **Tutor → Tutor plan**. Each teaching week has a 50-minute outline with a private set of prompts and worked answers. In **Rehearse a lecture**, choose 12, 60, 800 or 1,000 synthetic learners. Try a first check, explanation, second check and exit ticket. Rehearsal exercises the same response calculations locally. It creates no room or network traffic for students.

For a first session, ask students to open the [Week 1 walkthrough](https://engg1001.sciget.org/?learn=guide&week=1) and put their prediction into words. The three stages start with a line explained and progressively withdraw support. **My revision session** chooses three topics from recent quiz mistakes, predictions and failed mission checks on the device. A message about a missed check suggests what to inspect. It cannot determine what the student was thinking.

### Teach with two screens

1. Open [Live](https://engg1001.sciget.org/?live=1) on a private laptop, create a room and save its lecturer key. Choose **Open projector window** and move only that window onto the projector. The display gets a QR code, public slides, published questions, scores for engineering challenges, and poll results after reveal. It uses a separate random local channel on this computer. Keep the lecturer window open. **Stop projection** blanks the display.
2. Select **Round mission**. Show **Objective**, then **Trace together**. Ask what changes on each line. Open **First check** and give the class a minute to predict the output. No Python download is needed to answer.
3. Watch the private response count. Choose **Close check and show results** to show the output and number correct, including for one response. A lone response reveals whether that student was correct. Below 70% correct, a button offers to work through the example. Choose **Second check** to see how the same students respond to a different example. Matched counts require three repeat respondents. This is a change in responses and cannot establish a learning effect.
4. Use **Open class vote** for the scored coding round. The vote automatically closes the slide. Between rounds choose **Exit ticket** for three fresh predictions. Save the current breakdown with **Download progress CSV** before moving on. Individual code and free text stay out of this file.
5. Students can submit three short questions through **Class questions**. Choose **Send to lecturer** and check the receipt. The lecturer can use **Questions** to publish, dismiss or remove them, or mute a sender for this room. Senders see their own status changes. Everyone can upvote each published item once per seat. The wall hides author names. Timing and wording can still identify someone in a small class. Never include personal details. At most 32 questions may be queued or open, including eight published at once.

### Practise together

During a coding round open **Pair programming**. A driver creates an invite and tells a neighbour the code privately. The neighbour requests pairing and the driver confirms the displayed alias. This starts a separate shared starter. Edits go through the service to the partner after a brief pause. A draft holds 6 KB. Either person can leave. **Give partner the keyboard** transfers control with the latest text. Check unfamiliar code carefully before explicitly running in a separate local Python worker. Only run trusted code. Pair runs are unscored. When a partner leaves or time runs out, **Your last copy** keeps a read-only draft in this tab. Copy it before joining a new pair, leaving class or reloading. On a driver reload the app asks the navigator for the last shared text, which may lack recent edits. The service keeps pairing roles for reconnection, without saving the shared source. Use the normal notebook to submit individual checks.

### Engineering expedition

Open [the playground](https://engg1001.sciget.org/?learn=play&week=4). Each of the 14 stops has a starter, objective, visual result, text values and worked solution. Python produces a finite sequence called `samples`. Edit, run and replay the simulation or move its slider. A completed stop adds one field sample and 40 XP once. The Map tracks the collection. The models simplify engineering systems for practice. Week 11 assumes constant acceleration on each one-second interval. Week 13 replays a seeded sample. Week 9 checks the alarm values and presence of a plot. Discuss labels and interpretation by eye.

In Live choose **Start optimisation challenge** between rounds for Weeks 3, 4, 7, 13 or 14. Use **Open engineering challenge** as a student, run the program and explicitly submit its numerical samples. The service computes the score, keeps each rover’s best in the current challenge and shows the top ten. Students can construct samples directly. Treat the leaderboard as a prompt to explain their algorithm.

### Assessment practice

The [quiz trainer](https://engg1001.sciget.org/?learn=quiz&quiz=6) has five items per set and 20 versions per quiz. Quizzes 1–10 follow practical Weeks 2, 3, 4, 6, 7, 8, 9, 10, 11 and 12 in the proposed Semester 1 2027 schedule. Week 5 is reserved for mid-semester practice. Week 13 has no scheduled quiz. Use [testing challenges](https://engg1001.sciget.org/?learn=tests) to critique eight simulated code suggestions with one literal assertion each. Check current course AI rules separately.

The [printable bank](https://engg1001.sciget.org/?learn=bank) includes four grouped papers and a combined paper. Each of 14 topics has a tracing and a writing task with 20 parameter sets each. Print the student sheet and marking guide separately using the same set number. The one-plus-three practice marks allow credit for reasoning even with syntax mistakes. These are original practice exercises based on a proposed schedule. Confirm final coverage and allowed techniques against the published assessment brief. The timed simulator is still under Arcade.

### Moving devices and working offline

Use **Saved on this device → Download progress**. Backups include private solo code, notes, equipment, achievements and progress. Room credentials, pair drafts, personal data files and unfinished exam papers are excluded. A preview shows counts before replacing local work. Keep the option for more complete seven-day records selected to preserve finished recall attempts across backups. Ties favour the more recent set. Only import your own file. Importing runs no code. Browser storage can be evicted. Back up before switching devices, clearing storage or using a lab computer.

On the course domain, choose **Download practice for offline use** while online. Wait for **Offline practice ready** before going offline. Open the course homepage without a room invitation. The app checks file hashes, keeps the previous version through incomplete updates and offers **Remove offline copy**. Updates can download a replacement bundle when connected. Live rooms, room links and the optional example require a network connection. The shared platform may retain its own cached Python runtime. Clearing personal progress and removing offline files are separate controls.

## Start a five-minute pair exercise

Open [Code Scramble for Week 5](https://engg1001.sciget.org/?week=5&arcade=scramble). Ask pairs to put the four lines in order and predict which list changes. Run the order, swap roles, then open [the Week 5 Bug Hunt](https://engg1001.sciget.org/?week=5&hunt=1). Use **Visualise** to compare a slice with an alias. A shared number means the two names refer to the same object.

## Run a live rally

For a large lecture, ask students to open [Code Rover](https://engg1001.sciget.org/) and run one cell before class. This spreads the initial Python download over time.

1. Open [Live](https://engg1001.sciget.org/?live=1) and choose **Create lecturer room**. Use **Save lecturer key** on a private device. Project the eight-character code or use **Copy join link**. Students choose **Join rally** to get a rover name. **Lock joining** closes admission to new seats. Existing seats can reconnect. An unused seat can be reassigned after a minute offline, so briefly unlock joining if a returning student needs a new seat.
2. Choose a week and coding time. **Open class vote** starts a new question. Each student can change their vote until you close it. Only the last confirmed choice counts. The projection shows participation while the **Lecturer dashboard** contains the live breakdown. Keep the dashboard closed when projecting. Python prepares in the background while the class gathers and votes. Give the class a moment to check for **Python ready** on short rounds.
3. Choose **Reveal answer and start coding**. This awards 10 points per correct prediction. Students choose **Open coding mission** to work in their notebook. They can use hints, retry, and ask for help. A passing run unlocks a numerical finish problem with a value that varies by seat. Students have three attempts to earn 50 points. Finishing early has no bonus. The rover on the leaderboard shows the class moving towards a shared goal.
4. Open **Lecturer dashboard** on a private screen. You can see who has voted, how many runs and checks each rover has completed, and who has raised a hand. Look for common missed checks before explaining the next step. The history shows aggregate results by round. **Download progress CSV** saves a snapshot locally.
5. **Finish round** freezes points. Timed rounds also finish automatically. Choose a new week and open the next vote to keep the leaderboard going. Students with the same score share a rank. **End class** and **End for everyone** close the room and remove results from the live service.

If you lose the lecturer tab, go to **Live → Resume with lecturer key** and choose the private JSON file. This transfers control to the new tab. Anyone with the file can control that room until it closes. Keep it off shared drives and remove it afterwards. Only share the join link with students.

Any visitor may host a separate practice room. The join link contains just the room code. The live service keeps a random seat key, assigned alias, votes, check results, help flags and finish outcomes for up to three hours. It receives the numerical finish answers for checking. It uses network prefixes to throttle bursts of new rooms or seats. The class sees the top ten aliases and scores, its own results and aggregate counts. Only consenting partners receive shared cell text. Personal practice history stays private. The class goal counts students online or participating in the current activity. A lecturer's downloaded copy is independent of the room lifetime.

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
4. Invite students to open **Class pace** in the notebook or Live view. They can change their choice or tap it again to withdraw. Read all three totals from the first response in the lecturer feedback bar. Signals are held on open connections and reset on disconnect or a new round. They never appear in the roster, leaderboard or CSV. A change in totals when someone leaves a small group can reveal their choice. Explain this before inviting responses.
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
node apps/code-rover/test/campaign.mjs
node apps/code-rover/test/live.mjs
node apps/code-rover/test/crew.mjs
node apps/code-rover/test/rescue.mjs
```

The test creates a room, connects independent browsers, runs Python, recovers the lecturer seat, closes the room and checks that rejoining fails. The ordinary catalogue and offline builds link to the online classroom. Solo practice stays local.

Run `node apps/code-rover/test/local-class.mjs` to test 360 concurrent student connections on the local Worker. Add `--crews` to verify six equal crews, every scoreboard and the private pace totals. Use `--rescue` to exercise two ballots, six crews, matched results and a shared boss victory. The students share four test browsers, so this does not measure a lecture hall's wireless capacity or hundreds of Python downloads.

Use `node apps/code-rover/test/hall.mjs 800` or `1000` for local admission, acknowledgement and simultaneous reconnect tests using the real seat client. These measure browser connections on one computer. Validate campus bandwidth, large simultaneous kernel downloads and physical tablet behaviour separately. Run `test/curriculum.mjs` against the shipped Python and `test/offline-practice.mjs` against a staged course build. The deployment runs the staged browser suites, including a temporary lecture with moderation, projector, optimisation and pairing, before publishing. It closes the temporary public verification rooms when each check finishes.

Run `node apps/code-rover/test/autopilot.mjs` for the multi-device Week 8 rehearsal. The release captures the active Cloudflare version before publishing and records the candidate from Wrangler. A failed classroom suite gets one retry in a new room. On a failed or timed-out published site or classroom check the rollback job restores the previous Worker version with its assets, only when the candidate is still current and the previous version immediately precedes it. When publication stops before printing an ID, the recovery job verifies this run’s release marker against the active version first. Split traffic, conflicting deployments or an unverifiable version require manual investigation. The job also handles cancelled checks if GitHub can still schedule it. Ending an entire workflow can prevent recovery. End active rooms before a planned rollback and reopen the page after a version change. The job verifies the active version and homepage. Cloudflare storage, browser data and open tabs are outside this operation.

Export backups before rollback. Student progress v14 and lecturer plans in semester storage v12 migrate from the previous keys. The older app sees the earlier state. Explicit opt-out, clearing or replacing an archive can remove the older copy. Use a separate browser profile for older plans and retain the current backup for reimport after upgrading. For rollback, restore a verified Worker and its matching assets together. Keep the Classroom binding and migration. If offline content must be withdrawn, first publish a compatible worker whose activation deletes only caches with the prefix `engg1001-practice-`. Disconnected devices need to reconnect to receive a replacement. Avoid deleting the classroom migration. Run all public changes between teaching sessions and ask students to reopen the site.

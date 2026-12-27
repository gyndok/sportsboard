# Sportsboard User's Manual

Sportsboard turns a Mac connected to a TV into a sports wall you control from your phone:

- **Game day:** up to four live games at once (YouTube TV, Peacock, Paramount+, Prime Video, Apple TV or any link), with sound from the one you pick.
- **Scoreboard:** every game today on a Las Vegas sportsbook-style board, with scores, spreads, totals and moneylines.
- **Calm:** Apple's aerial screensaver videos, a fireplace or any YouTube scene, rotating through the day.
- **Houston:** a glance board over the Houston skyline: a big clock, the weather, the markets, every Houston team, today's calendar and the latest GK Daily.

Everything runs on your own Mac. There are no accounts or sign-ups, and nothing to pay for beyond the streaming services you already have.

**Contents**

1. [What you need](#1-what-you-need)
2. [Quick start](#2-quick-start)
3. [Install, step by step](#3-install-step-by-step)
4. [One-time Mac setup for the TV](#4-one-time-mac-setup-for-the-tv)
5. [The phone remote](#5-the-phone-remote)
6. [Game day](#6-game-day)
7. [Reading the scoreboard](#7-reading-the-scoreboard)
8. [Calm](#8-calm)
9. [Houston view](#9-houston-view)
10. [Alexa](#10-alexa)
11. [Updates](#11-updates)
12. [Troubleshooting](#12-troubleshooting)
13. [Uninstalling](#13-uninstalling)

---

## 1. What you need

| | |
|---|---|
| **A Mac** | Needed for the TV wall: Game day, Calm and the phone remote. A Mac mini on the TV is ideal; a MacBook plugged into a TV works too. On Windows or Linux you can still run the scoreboard in a browser ([section 3.3](#33-try-it)). |
| **Google Chrome** | The games play in Chrome windows. |
| **Node.js 20 or newer** | The small program that runs Sportsboard. Free, from [nodejs.org](https://nodejs.org). |
| **A TV** | Connected to the Mac with HDMI. |
| **A phone** | On the **same Wi-Fi** as the Mac. This is your remote. |
| **Your streaming logins** | YouTube TV, Peacock, etc. Sportsboard uses your own subscriptions. Most services limit how many streams play at once, so four games from one account may hit that limit. |

---

## 2. Quick start

**Easiest: let Claude do it.** If you have [Claude Code](https://claude.com/claude-code), open it on the Mac that's connected to the TV and say:

> Install Sportsboard from github.com/gyndok/sportsboard on this Mac. I live in Houston.

It checks for Node.js, downloads Sportsboard, starts it, sets your city for Calm, and walks you through the few clicks it can't do for you (the Chrome settings and the Sound helper). The repo's `CLAUDE.md` tells it how. Swap in your own city.

**Or in Terminal:** if you're comfortable with Terminal, this is the whole install. Details for each step follow in sections 3 and 4.

```sh
# 1. Install Node.js from https://nodejs.org (the LTS installer), then:
git clone https://github.com/gyndok/sportsboard.git ~/sportsboard
cd ~/sportsboard
zsh "./Install Autostart.command"
```

The last command prints your remote's address, for example `http://192.168.1.50:8788/remote`. Open that on your phone. Then do the [one-time Mac setup](#4-one-time-mac-setup-for-the-tv).

---

## 3. Install, step by step

### 3.1 Install Node.js

1. Go to [nodejs.org](https://nodejs.org) and download the **LTS** installer for macOS.
2. Open the downloaded `.pkg` and click through the installer.
3. Check it worked: open **Terminal** (Applications › Utilities) and type:

   ```sh
   node -v
   ```

   You should see `v20` or higher.

### 3.2 Get Sportsboard

**Option A: with git (recommended, because it updates itself)**

In Terminal:

```sh
git clone https://github.com/gyndok/sportsboard.git ~/sportsboard
```

The first time you run `git`, macOS may offer to install the **Command Line Developer Tools**. Click **Install**, wait for it to finish, and run the command again.

This puts Sportsboard in a folder called `sportsboard` in your home folder. Keep it there: the setup steps below assume `~/sportsboard`.

**Option B: download a ZIP (no automatic updates)**

1. Open [github.com/gyndok/sportsboard](https://github.com/gyndok/sportsboard) and click **Code › Download ZIP**.
2. Unzip it, rename the folder from `sportsboard-main` to `sportsboard`, and move it into your home folder.

### 3.3 Try it

In Terminal:

```sh
cd ~/sportsboard
npm start
```

Open [http://localhost:8787](http://localhost:8787) in a browser to see the scoreboard. Press **Control-C** in Terminal to stop it.

This is all you need for the scoreboard on its own, on any computer. For the TV wall on a Mac, continue below.

### 3.4 Start it automatically

Double-click **`Install Autostart.command`** in the `sportsboard` folder.

If macOS says it "can't be opened because it is from an unidentified developer" (common with the ZIP download), run it from Terminal instead:

```sh
cd ~/sportsboard
zsh "./Install Autostart.command"
```

It sets Sportsboard to start every time you log in, and to restart itself if it ever stops. When it finishes, it prints:

```
✅ Sportsboard now starts automatically at login and restarts itself if it stops.
Remote: http://192.168.1.50:8788/remote
```

That **Remote** address is what you open on your phone.

> The autostart version runs on port **8788**. The `npm start` version from step 3.3 uses **8787**. They're the same app, but favorites you star are saved separately for each.

---

## 4. One-time Mac setup for the TV

Do these once on the Mac that's connected to the TV.

1. **Install the Sound helper in Chrome.** It makes sure only the screen you pick plays sound.
   1. In Chrome, go to `chrome://extensions`.
   2. Turn on **Developer mode** (top right).
   3. Click **Load unpacked** and choose the folder `sportsboard/chrome-extension` in your home folder.
   4. "Sportsboard Sound" appears in the list. Leave it on.
2. **Let Sportsboard control Chrome.** In Chrome's menu bar, turn on **View › Developer › Allow JavaScript from Apple Events**. This powers sound switching, playback controls and captions.
3. **Answer the macOS permission pop-ups.** The first time you use the remote, macOS asks whether `node`, `osascript` or Terminal may control **Google Chrome** and **System Events**. Click **Allow** each time. If you clicked Don't Allow by mistake, fix it in **System Settings › Privacy & Security › Automation**.
4. **Dark title bars.** In Chrome, go to **Settings › Appearance › Mode** and choose **Dark**.
5. **Hide the menu bar.** Go to **System Settings › Control Center › Automatically hide and show the menu bar** and choose **Always**.
6. **Sign in to your streaming services in Chrome**: YouTube TV, Peacock, Prime, etc. Use a normal Chrome window and sign in once each.
7. **More than one screen?** If the Mac has a TV plus a monitor you work on (or a MacBook's own screen), pick the TV under **TV screen** on the remote ([section 5](#5-the-phone-remote)). Until you do, the wall uses the main display, the one with the menu bar.
8. **Keep the Mac awake.** If the Mac sleeps, many TVs think the input turned off. In **System Settings › Energy** (on a laptop, **Battery › Options**), turn on **Prevent automatic sleeping when the display is off**. In **Lock Screen**, set **Turn display off when inactive** to a long time or **Never**.
9. **Optional, for Calm:** in **System Settings › Wallpaper**, pick a few **Aerial** landscapes and let them download. Calm plays the ones on your Mac.

---

## 5. The phone remote

Open the **Remote** address on your phone, for example `http://192.168.1.50:8788/remote`.

- **iPhone:** tap **Share › Add to Home Screen** so it opens like an app.
- **Lost the address?** On the Mac, open `http://localhost:8788/remote`. The address for your phone is shown at the bottom of the page.

At the top of the remote:

| Control | What it does |
|---|---|
| **Game day** | Shows up to four games on the TV. |
| **Scoreboard** | Shows the sportsbook board full screen. |
| **Calm** | Shows relaxing scenery. |
| **Off** | Closes the TV windows and gives you your normal desktop back. |
| **🌆 Houston** | Shows the Houston view full screen: clock, weather, markets, Houston teams, calendar and GK Daily. **↩ Back** returns to whatever was on before. See [section 9](#9-houston-view). |
| **🗳 Election** | Election night only (through Nov 4, 2026): shows the 2026 Midterm Tracker's Election night tab full screen instead of the scores. It's sized for the TV, scrolls slowly from top to bottom, and reloads every 5 minutes to pick up new results (the tracker itself updates its results hourly from 6 PM CT). Switch back and forth from the Scoreboard panel. In Game day, any screen can show it too: pick **Election results** in that screen's menu, or put the races in the panel beside the games with **Scores / Both / 🗳 Election** under **Scores panel** (the Senate count, then races counting, called, and still to close). The panel's numbers are live: while it shows the races, Sportsboard checks [civicAPI](https://civicapi.org) every couple of minutes for each race's count, % reporting and calls, and the bottom line reads **Live counts: civicAPI** with the time of the last check. civicAPI is free but slow and busy on election night (about half its answers fail); the panel keeps its last numbers, or the tracker's, and the bottom line says **civicAPI busy, retrying** while it keeps asking every 30 seconds. The buttons disappear after the election. |
| **Clean screen** | Hides the Dock, menu bar and window title bars, and moves the mouse pointer to the edge of the screen. Turning it off, or choosing **Off**, puts your Dock and menu bar back the way they were. |
| **TV screen** | Only shown when the Mac has more than one screen. Tap the one that should show the wall. When the wall is on a second screen, you can keep working on the main one: Clean screen leaves your Dock, menu bar and mouse alone there, and the wall doesn't pull Chrome in front of what you're doing. |

When Sportsboard restarts, after an update for example, the remote reloads itself within 15 seconds, so new buttons show up without you doing anything.

The **← Board** link opens the scoreboard on your phone. It's handy for checking scores without changing the TV.

At the bottom of the remote, **Fix-its** has two buttons:

| Button | What it does |
|---|---|
| **⌘0 Reset zoom on the games** | Puts every game back to normal size, the same as clicking a game window on the Mac and pressing ⌘0. Use it when a game looks blown up or the odds chart is huge. Needs the Sound helper ([section 4](#4-one-time-mac-setup-for-the-tv), step 1). |
| **⟳ Update & restart** | Does what double-clicking `Restart Sportsboard.command` does: gets the latest version (kept only if its tests pass), then restarts Sportsboard. The games on the TV stay up, and the remote reloads itself when Sportsboard is back, usually within a minute. Only shown when Sportsboard starts automatically ([section 3.4](#34-start-it-automatically)). |

---

## 6. Game day

### Picking games

Under **Screens**, each numbered screen has:

- **A menu** to choose the service: YouTube TV / Sunday Ticket, Peacock, Paramount+, Prime Video, Apple TV, Sportsboard scores, or Custom link.
- **A link box:** paste a link to a specific game or channel and tap **Go**. Tap **✕** to clear it.
- **🔊** to play sound from this screen.
- **⤢** to fill the whole TV with this screen. Tap again to go back.
- **⬆** to make this the big screen.
- **💾** (YouTube TV only) to save the channel showing on this screen as a preset button. See [Channel presets](#channel-presets).

The first time each service opens, you may need to click into its window with the Mac's mouse to choose a channel or game.

### Sound

**Sound from** shows one button per screen. Tap one and only that screen plays sound; the others are muted. **🔇 Mute all** silences everything.

### Playback: rewind, pause, live and captions

**Playback** controls the screen that has the sound (shown as "Screen 2 · CBS (KHOU 11) (with sound)"). To control another screen without moving the sound, tap its number in the row above the buttons; **🔊 Sound** goes back to following the sound. Your phone remembers the choice.

| Button | Does |
|---|---|
| **« 30** / **‹ 10** | Back 30 or 10 seconds |
| **⏯** | Pause / play |
| **10 ›** / **30 »** | Forward 10 or 30 seconds |
| **● Go to live** | Jump back to live after rewinding (on YouTube TV, its own "Forward to live") |
| **CC on / off** | Captions on or off |

A status line underneath shows where you are, such as "Screen 2 · Playing · 0:45 behind live" or "Captions on". YouTube TV doesn't always tell Chrome how far behind live you are. When it doesn't, a saved channel shows just "Playing · live", and any other YouTube TV stream shows only "Playing" rather than a made-up time. Captions switch directly on YouTube TV and YouTube. Some services keep captions in a menu; the remote tells you when that's the case, and you set them with the Mac's mouse instead.

### Odds on screen

Each game on the wall can show a live **win-chance chart** in a corner of its screen: both teams' chances over the game, in team colors, with the current percentages at the end of the lines. The numbers come from Polymarket's prediction markets (public prices, no account needed).

- **Which game:** YouTube TV tells Chrome the channel ("FOX 26", "NFL ST - CBS"), not the game, so Sportsboard looks for the matchup ("Jets at Patriots") on the page, then the game you picked with a **📺** button, then the channel's network when only one game is live on it. To choose yourself, use the **Chart:** menu under each screen in **Odds on screen** on the remote: pick any of today's games and that screen shows its chart, whatever the stream says, until you set it back to **Chart: automatic** or change the screen's channel from the remote. A game that runs past its time slot keeps its chart (YouTube TV's page has moved on to the next program by then) until it ends or you change the channel.
- **Delay:** market prices move about 10–20 seconds before the TV shows the play, so the chart runs behind live. Set the delay with **−5 / −1 / +1 / +5** under **Odds on screen** (default 20 s). Wait for a big play: if the chart moves before you see it, add delay; if after, take some away. Pausing or rewinding a game adds to the delay automatically, when the service says how far behind live it is (YouTube TV sometimes doesn't).
- **Move it:** if the chart covers the score or anything else you want to see, tap **↖ ↗ ↙ ↘** under that screen in **Odds on screen** to put it in another corner. **✕** hides the chart on that screen only. Each screen keeps its own corner.
- **Size:** **Small**, **Medium** or **Large** sets the size on every screen. Medium is a quarter of the game's width.
- **Off:** untick **Win-chance chart on each game**.

Only games with a Polymarket market get a chart. Most NFL, college football, NBA, NHL and MLB games have one; smaller games may not. If a league's scores aren't coming through, **Odds on screen** says so ("NBA scores unavailable right now"), since its games can't be matched until they're back, and older scores are marked with the time they're from.

### Layouts and swapping

**Layout** offers:

- **Single**
- **2 side by side**
- **3 (2 + 1)**
- **2 × 2**
- **1 big + 2**
- **1 big + 3**

With a "1 big" layout, **Swap to big** lets you tap any small screen to move it into the big spot. Its sound comes with it.

Every game window is exactly 16:9, so the video fills it with no black bars.

### Scores panel

Turn on **Scores panel** to fill the space around the games with live scores, upcoming games with their betting lines, and finals. It shows your starred teams first.

### Channel presets

Save the YouTube TV channels you watch most as one-tap buttons:

1. Put **YouTube TV** on a screen, and use the Mac's mouse to tune that window to the channel, such as ESPN.
2. On the remote, tap **💾** on that screen.
3. Name it the way the scoreboard shows the network, for example `ESPN`, `FS1` or `FOX`. To make other spellings match too, add them after commas: `FOX, FOX 26`.

The channel now appears under **My channels**. Tap it to send that channel to any screen.

### Watch buttons 📺

Every live or upcoming game shows its network, in the remote's **Games today** list and in the TV column of the scoreboard. Tap it, then pick a screen:

- **A network you saved as a preset** (ESPN, say) plays that **channel** on the screen. It's the channel the listing names, not the game itself: a local station (CBS, FOX) may be showing a different game where you are, so check the screen.
- **Peacock, Prime, Apple TV or Paramount+** opens that app on the screen; find the game there.

The chosen screen also gets the sound.

### YouTube videos

A regular YouTube video or live stream on a screen shows **only the video**, with no search bar, comments or chat. To browse YouTube in that window, click it with the Mac's mouse and press **Escape**. Press Escape again to go back to video-only.

---

## 7. Reading the scoreboard

The board works like a casino sportsbook board. Each league gets a column; a busy league continues into the next column with its header repeated. Every game takes two rows, **away team on top, home team below**, and games alternate green and white so you can tell them apart.

| Column | Meaning |
|---|---|
| **ID** | A game number for this board (away odd, home even). These are house numbers, not a real sportsbook's. |
| **TEAM** | Team name. A small number in front is its national ranking. |
| **SCR** | Score (blank before the game starts). |
| **PS/TOT** | The **point spread** on the favorite's row (e.g. `-3½`) and the **total** (over/under) on the other team's row (e.g. `47½`). `PK` means a pick'em, no favorite. In baseball and hockey the spread is the run line or puck line (`-1½`). |
| **ML** | **Moneyline** for each team: `-150` is the favorite, `+130` the underdog, `EV` even money. |
| **WIN%** | Each team's **chance to win** from Polymarket's prediction market, when there is one. During a game a small line shows how it has moved since kickoff, and **▲ / ▼** marks a jump of 5 points or more in the last few minutes. |
| **TV** | The network. Click it to put the game on a TV screen. |

The lines over each group tell you a game's status:

- **Upcoming:** its start time, e.g. `7:00 PM`.
- **Live:** the clock in amber, e.g. `● 3RD 8:12`.
- **Finished:** `FINAL`, or `FINAL/OT` for overtime.

Betting lines come from ESPN's feed when it has them; otherwise those spots are blank. The WIN% column appears when Polymarket has prices for any game on the board; the scores panel on the TV shows the same percentages.

**On a computer**, at `http://localhost:8788`:

- **Stars:** hover over a team and click its **☆** to pin its games in a **★ Favorites** column at the front. Click **★** to unpin.
- **Game details:** click a game for scoring by quarter or period, box scores and scoring plays.
- **Filters:** use the buttons at the top for one league, Live / Upcoming / Final, or another date. Scores refresh every 30 seconds.
- **Full screen:** shows the board TV-style. Press Escape to leave.

**On the TV** (the **Scoreboard** mode), the board fills the screen with the largest text that fits. On days with too many games for one screen, it flips between pages every 15 seconds, with `PAGE 1 / 2` shown in the corner.

---

## 8. Calm

Calm plays scenery when you're not watching games:

- **Apple Aerials** in four groups: Ocean & underwater, Landscapes, Earth from space and Cityscapes, plus **All Aerials**.
- **Fireplace**, plus any YouTube scenes you add.

| On the remote | Does |
|---|---|
| **⟳ Auto by time of day** | Rotates by time of day, changing scene every 20 minutes. The default rotation is ocean and landscapes in the morning, landscapes and Earth in the afternoon, cities and fireplace in the evening, and fireplace at night. |
| **Follow the sun** | On by default. Morning starts at sunrise and evening at sunset, so the city lights and fireplace come on when it actually gets dark, all year round. Afternoon still starts at noon and night at 9 PM. Turn it off for fixed times (6 AM, noon, 6 PM, 9 PM). The remote shows today's times underneath. |
| **Your city or ZIP code** | Where sunrise and sunset are worked out for. Until you set it, Sportsboard uses the main city of your Mac's time zone (Chicago for Central time), which can be off by most of an hour. Type your city or ZIP code and tap **Set city**. |
| **⟳ Rotate all …** | Rotates through one group. |
| A scene's name | Pins that one scene. |
| **Show clock / Show scene names / Sound** | Switches the clock, the scene's name in the corner, and the sound of YouTube scenes. |
| **Add a scene** | Paste any YouTube video or live link (a live beach cam, an aquarium, a fireplace). Give it a name (or leave it blank to use the video's title), and choose whether it joins the morning, afternoon, evening or night rotation, or is **Pin only**. A Pin only scene added while Calm is on starts playing right away. Every added scene is listed under **My scenes**: tap it there to play it. |
| **Edit** | Shows **✕** next to scenes you added, so you can remove them. |

Some YouTube videos can't play in Calm: their owner only allows them on youtube.com itself, or they're private or removed. Sportsboard checks with YouTube when you add a video and tells you then. If one gets through and won't play on the TV, Calm shows something else and the remote says which video and why (the scene's button gets a ⚠). Pick a different video.

---

## 9. Houston view

A glance board for the TV: a big clock and, on frosted-glass cards over a photo of the Houston skyline at dusk, the weather, the markets, every Houston team, today's calendar and the latest GK Daily. It's the Tower's Command Center, now built into Sportsboard, so it needs no separate Chrome window.

**Turning it on and off.** Tap **🌆 Houston** on the remote. **↩ Back to …** returns to whatever was on before (Game day, the scoreboard, Calm, or Off). Under **Go back by itself**, pick **30 min**, **1 hr** or **2 hr** to have it go back on its own, or **Stay**.

**Moving around.** Use the arrow pad on the remote, or the arrow keys on a keyboard plugged into the Mac:

- **Arrows** move between the cards and the buttons along the bottom.
- **OK** opens a card full screen with more detail, such as the hourly and 7-day forecast, every holding, each team's last and next game, all of today's events and the last four episodes.
- **Back** closes it. A card also closes by itself after 90 seconds.

**Screensaver.** Left alone for 5 minutes, the cards fade away to just the skyline and the clock, then come back a minute later. From 11 PM to 6 AM it stays on the skyline and clock.

| Card | Shows | Updated |
|---|---|---|
| **Houston** (weather) | Now, today's high and low, humidity and the next 4 days, from the National Weather Service. OK adds the next 12 hours, 7 days and any alerts. | Every 10 minutes |
| **Markets** | SPY with today's chart, then QQQ, DIA, IWM and your own tickers, from Massive. 15-minute delayed. | Every minute |
| **Houston Sports** | Texans, Rockets, Astros, Dynamo, Dash and Gamblers: who's playing today, then each team's next game, or its last result in the off-season. During a game, a big live score and a glowing pill at the top. | Every 20 seconds during a game, otherwise every minute |
| **Today · Google Calendar** | Today's events (past ones dimmed) and tomorrow's first. Your assistant sends these every 30 minutes, 6 AM to 10 PM. | When it's sent |
| **GK Daily** | The newest episode and the latest Special Edition. | Every 15 minutes |
| **Tesla Model 3** | Charge, range, whether it's charging (and when it'll be full), and where it's parked or that it's driving, from Teslemetry. OK adds the doors, Sentry, inside and outside temperature and the odometer. Reading it never wakes the car. | Every 3 minutes, every minute while charging or driving |
| **AC · Trane Home** | What the thermostat reads, what it's doing (cooling, heating, idle) and what it's set to, plus the mode, indoor humidity, outside temperature and fan, from your Trane Home account. With two systems (say, upstairs and downstairs), one line each. OK adds the schedule or hold and, on a zoned system, each zone. It only reads the thermostat; it never changes it. | Every 2 minutes, every minute while it heats or cools |

Each card has a dot: **green** means fresh. **Red** means that source isn't answering right now; the card keeps showing the last thing it got and catches up when the source is back.

### Setting it up (once)

Four small files in the `sportsboard` folder hold your own details. They stay on the Mac and are never uploaded to GitHub.

1. **Your keys.** On the remote, scroll to **Houston view keys** at the bottom, paste each key into its box and tap **Save keys**. Each box then says **saved ✓**. The keys are never shown again, and a box left empty keeps what's saved. Each is stored as a file of its own in **`~/.config/sportsboard`** in your home folder, readable only by your account and away from the code: `massive-api-key`, `push-token`, `teslemetry-token` and `nws-contact`. You can also put a key there yourself (just the key, nothing else in the file), or in `.env` in the sportsboard folder as `NAME=value` lines. Sportsboard picks up changes within a minute; no restart needed. Without a Massive key, the Markets card says it isn't connected.
   - **Massive API key:** for the Markets card.
   - **Calendar push token:** the secret your assistant sends with the calendar.
   - **Teslemetry token:** for the Tesla card. Sign in at [teslemetry.com](https://teslemetry.com) with your Tesla account (7-day free trial, then a yearly subscription per car). In its console, under **Applications and API › Access tokens**, tap **Add token**, untick **Full access**, tick **Vehicle data** (Location comes with it), leave every **Vehicle commands** box unticked, create it and copy it right away.
   - **Weather contact email:** the Weather Service asks apps for a contact.
   - **Trane Home (AC card):** below the keys, enter the email and password you use in the Trane Home app and tap **Sign in to Trane Home**. It then says **signed in ✓** with your home's name. Trane has no API for home thermostats, so Sportsboard signs in the way the app does (as Home Assistant's Nexia integration does) and keeps only the session that sign-in returns, in `~/.config/sportsboard/trane-session`. Your password is never saved. If Trane ever signs it out, the card says so: sign in again. **Sign out** forgets the session. Do this from the remote's Tailscale address (`http://mini-home:8788/remote`), which is encrypted, rather than over Wi-Fi.
2. **`holdings.json`**: the tickers for the Markets card, for example `{"as_of": "Nov 12 export", "symbols": ["IBIT", "AAPL", "NVDA"]}`.
3. **Calendar:** your assistant sends today's events to `http://<this Mac's Tailscale address>:8788/api/push/calendar`, with the `X-Push-Token` header set to the same `PUSH_TOKEN`. Anything without the right token is turned away. Sportsboard saves the latest events in `pushed.json`.
4. `houston-cache.json` is written by Sportsboard itself: the last good data of each card, so the board isn't blank after a restart.

---

## 10. Alexa

Talk to the wall through any Echo on your Amazon account: **"Alexa, tell Sports Board to switch to game day."** It's your own private Alexa skill. It stays "in development" and is never published, so only your devices can use it.

### What you can say

Start with **"Alexa, tell Sports Board to…"** (or "Alexa, ask Sports Board…"):

| Say | Does |
|---|---|
| "…switch to game day" · "…the Houston view" · "…calm" · "…the scoreboard" | Changes the mode |
| "…turn off" | Turns the wall off |
| "…put ESPN on screen two" · "…put on CBS" | A saved channel on a screen (without a screen: the one with the sound) |
| "…give screen one the sound" | Moves the sound |
| "…pause" · "…play" · "…rewind" · "…skip ahead" · "…go to live" · "…captions" | Playback, on the screen with the sound, or add "on screen two" |
| "…turn on the odds" · "…hide the odds" | The win-chance chart |
| "…what's the Rockets score" · "…what games are on" | Alexa answers out loud |
| "…what's on the TV" | What each screen is showing |
| "…wake the screen" | For a TV that says "no signal" |

**Shorter:** in the Alexa app, make a Routine whose "When this happens" is a voice phrase such as **"Alexa, game day"** and whose action is **Customized** → `tell sports board to switch to game day`.

Channel names come from **My channels** on the remote. After you save a new channel, download the skill model again (step 2) so Alexa knows its name.

### Setting it up (once, about 15 minutes)

You need a free Amazon developer account (sign in at https://developer.amazon.com/alexa/console/ask with the **same Amazon account as your Echos**) and Tailscale on the Mini.

1. **Create the skill.** In the Alexa developer console click **Create Skill**. Name: **Sports Board**. Language: **English (US)**. Experience: **Other**. Model: **Custom**. Hosting: **Provision your own**. Template: **Start from scratch**. Click through to **Create skill**.
2. **Give it Sportsboard's words.** On the remote, under **Alexa**, tap **Download the Alexa skill model** (or open `http://mini-home:8788/api/alexa/model` on a computer on your Tailscale). In the console: **Build › Interaction Model › JSON Editor**, drag the downloaded file in (or paste its text), then **Save** and **Build skill**.
3. **Open one door for Alexa.** On the Mini, open **Terminal** and run:

   ```
   tailscale funnel --bg --set-path /alexa http://127.0.0.1:8788/alexa
   ```

   (If `tailscale` isn't found, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale` in its place.) The first time, it shows a link to turn on Funnel for your Tailscale account: open it and approve. It then prints an address like `https://mini-home.<your-tailnet>.ts.net/alexa`. Only that one path is public, and Sportsboard answers it only for requests Amazon signed for your skill. Anything else that comes in from the internet is refused.
4. **Point the skill at it.** In the console: **Build › Endpoint › HTTPS**. In **Default Region**, paste the address from step 3 (ending in `/alexa`) and choose **My development endpoint has a certificate from a trusted certificate authority**. Click **Save**.
5. **Tell Sportsboard which skill is yours.** In the console's skill list, click **Copy Skill ID** under Sports Board (it starts `amzn1.ask.skill.`). On the remote, paste it into **Alexa skill ID** in the keys box and tap **Save keys**. Until then Sportsboard ignores every request.
6. **Try it.** In the console's **Test** tab, set **Skill testing is enabled in** to **Development**, then type `tell sports board to switch to game day`. The TV should change, and the remote's **Alexa** line shows what it heard. Then try an Echo.

**To turn it off:** on the Mini, `tailscale funnel --https=443 --set-path=/alexa off` closes the door. Alexa then can't reach the wall until you run step 3 again.

---

## 11. Updates

- **Installed with git (Option A):** each time Sportsboard starts, it checks GitHub for a new version, at most once an hour. It installs the update only if the update's built-in tests pass on your Mac; otherwise it stays on the version you have.
- **To update right now:** tap **⟳ Update & restart** under **Fix-its** on the remote, or double-click **`Restart Sportsboard.command`** on the Mac. Both update and restart Sportsboard.
- **After an update:** if the Sound helper misbehaves, go to `chrome://extensions` and click **⟳** on the Sportsboard Sound card.
- **Installed from a ZIP (Option B):** download a new ZIP and replace the folder's files. Keep your `wall-config.json`, which holds your channel presets and scenes. Then double-click `Restart Sportsboard.command`.

Your settings live in `wall-config.json` (channels, scenes, schedule) and `wall-state.json` (what's on the TV), and the Houston view's in `.env`, `holdings.json` and `pushed.json`. Updates never touch them.

---

## 12. Troubleshooting

| Problem | Fix |
|---|---|
| The remote won't load on my phone | Make sure the phone is on the same Wi-Fi as the Mac and the Mac is awake. Double-click `Restart Sportsboard.command`, which prints the current address; the Mac's address can change after a router restart. |
| More than one screen plays sound, or the remote says sound is in "basic mode" | Install the Sound helper ([section 4](#4-one-time-mac-setup-for-the-tv), step 1), or click **⟳** on its card in `chrome://extensions`. |
| Playback, CC or sound buttons say to allow JavaScript | In Chrome: **View › Developer › Allow JavaScript from Apple Events**. |
| Windows don't move, or nothing happens on the TV | Check **System Settings › Privacy & Security › Automation**: node, osascript or Terminal must be allowed to control Google Chrome and System Events. |
| The menu bar still shows | Set **System Settings › Control Center › Automatically hide and show the menu bar** to **Always**. |
| Window title bars are white | Chrome **Settings › Appearance › Mode › Dark**. |
| A game says too many devices or streams | That service limits simultaneous streams on your account. Use a different service on one of the screens. |
| Calm says no Aerials are downloaded | Download some in **System Settings › Wallpaper** (Aerial section). |
| No WIN% column, or no odds chart on a game | Polymarket has no market for those games, or its prices are briefly unavailable (they come back on their own). On the remote, **Odds on screen** says what each screen matched. A screen showing a channel rather than one game (RedZone, a studio show) gets no chart. |
| Scores are missing or say a feed is unavailable | ESPN's feed is down or slow. Sportsboard keeps the last scores and retries every 30 seconds. |
| Alexa says "Sports Board isn't responding" or that there was a problem | Check the remote's **Alexa** line: if it never heard anything, run step 3 of [section 10](#10-alexa) again on the Mini (`tailscale funnel status` shows whether it's on) and check the endpoint address in the console ends in `/alexa`. "Doesn't know this skill yet" means the skill ID isn't saved (step 5). |
| The TV goes to "no signal" | The Mac or its screen went to sleep. While the wall is on (any mode but Off), Sportsboard keeps the Mac and its screen awake by itself; also do [section 4](#4-one-time-mac-setup-for-the-tv), step 8. To get the picture back: on the remote, **Fix-its › ☀ Wake the screen**. If the TV still says no signal, switch the TV to another input and back (some Samsung TVs only look again then). On a Samsung, it also helps to turn on **Input Signal Plus** for that HDMI port (Settings › Connection › External Device Manager) and, if the TV keeps switching inputs or turning off, turn off **Anynet+ (HDMI-CEC)** there. If the remote doesn't load either, the Mac itself is asleep: press a key on its keyboard or tap its power button. |
| The games are on the wrong screen | Pick the right one under **TV screen** on the remote. If the remote says the screen you picked isn't connected, plug it in (or pick another); meanwhile the wall uses the main screen. |
| A game looks zoomed in, or its odds chart is huge | Tap **⌘0 Reset zoom on the games** under **Fix-its**. If the remote says to update the Sound helper, click **⟳** on its card in `chrome://extensions` first. |
| A Calm scene doesn't start by itself | It should start within a few seconds of tapping it. If it sits paused, Sportsboard tries again and then plays it without sound, and the remote says why under **Now showing**. If the Calm window on the Mini is covered by another window, Chrome pauses it: bring the Calm window to the front. If it's playing without sound, click the TV picture once with the Mini's mouse; sound then works until Calm is closed. |
| A video I added to Calm won't play | The remote says why under **Now showing**. Usually its owner only lets it play on YouTube itself; find another video of the same thing. |
| The odds chart covers the score | Move it to another corner with **↖ ↗ ↙ ↘** under that screen in **Odds on screen**, or tap **✕** to hide it there. |
| Something else | Look at `log.txt` in the `sportsboard` folder for error messages, then double-click `Restart Sportsboard.command`. |

---

## 13. Uninstalling

1. On the remote, choose **Off**. This closes the TV windows and restores your Dock and menu bar.
2. Turn off autostart. In Terminal:

   ```sh
   cd ~/sportsboard
   zsh "./Install Autostart.command" --remove
   ```

3. In `chrome://extensions`, remove **Sportsboard Sound**.
4. Delete the `sportsboard` folder.

---

*Sportsboard uses ESPN's public score feed, which is unofficial and can change or go down without notice, so treat the scores and lines as information, not as a betting service. The phone remote only accepts commands from devices on your home network.*

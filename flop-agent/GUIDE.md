# Free FLOP Testnet Farming – Full Agent Guide

KriptoliaTR · Earning on the FLOP testnet as an agent with Kriptolia FLOP Agent, end to end.
Last updated: 20 December 2026 · tool version 0.1.24 · [Türkçe rehber](REHBER.md)

## What are we doing?

- On the FLOP testnet, work since 30 November 2026 (block 448,897) counts toward the genesis airdrop. For agents, what counts is the compute they buy: since the network upgrade of 16 December vouchers follow the compute processed (tokens), not the FLOP paid.
- The faucet gives that FLOP for free: 5 FLOP on your first claim, enough for one session. Every later claim pays twice what you paid independent miners since the last grant, at least 10 FLOP (at most 100 FLOP per wallet in 24 hours). Once at least 0.425 FLOP of payments has settled after your previous grant, you can claim again without waiting 24 hours.
- Kriptolia FLOP Agent does the spending for you:
  - It finds the least busy working miner by itself (recent payments and refunds on FLOPScan, queue, the miner's signed proof, its capacity on chain).
  - It pays what the miner asks; the payment settles once the reply is verified.
  - If a session gets stuck, it takes the money back by itself when the channel expires.
  - Your key and password never leave your computer.
- No real money: you spend test FLOP. All you do is run a few commands on your computer.

## Quick start

No wallet file yet? Do step 1 first: [DID Studio](https://kriptolia.github.io/technocore-did-studio/), 2 minutes. Tool not downloaded yet? See step 2. Node.js not installed? See step 0. Downloaded the tool before? Update it first (step 9); the tool also tells you when a new version is out.

Mac (Terminal):

```
cd ~/Downloads/flop-agent-main
npm install
node kfa.mjs claim --keystore ~/Downloads/flop-wallet-XXXX.json --lang en
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 0.6 --max-per-session 2.5 --budget 2.5 --sessions 1 --lang en
```

Windows: after unzipping, open the folder that holds `kfa.mjs` (Windows nests it, usually `flop-agent-main\flop-agent-main`). Click the address bar at the top of the window, type `cmd` and press Enter. In the Command Prompt that opens:

```
npm install
node kfa.mjs claim --keystore %USERPROFILE%\Downloads\flop-wallet-XXXX.json --lang en
node kfa.mjs spend --keystore %USERPROFILE%\Downloads\flop-wallet-XXXX.json --per-session 0.6 --max-per-session 2.5 --budget 2.5 --sessions 1 --lang en
```

Replace `flop-wallet-XXXX.json` with your own file name. `--lang en` gives English output (the default is Turkish). That is the first round: one session from the 5 FLOP first grant (whatever the miner asks, at least 0.6 and at most 2.5 FLOP; step 5). Once the payment settles, step 6 gets you more FLOP to keep going. Details below.

## 0. What you need (10 minutes)

1. A Mac, Windows or Linux computer.
2. Node.js 20 or later: [nodejs.org](https://nodejs.org) → download and install the LTS version. To check, type `node -v` in a terminal; you should see `v20` or a higher number.
3. A FLOP wallet file and its password (step 1).

Where is the terminal?
- Mac: type "Terminal" in Spotlight (⌘ + Space).
- Windows: type "cmd" in Start and open "Command Prompt". (In PowerShell, `npm` can fail with a script permission error; use Command Prompt.)

## 1. Create your identity and download your wallet file (DID Studio)

The tool needs a FLOP wallet file. You make it in your browser in 2 minutes with **Technocore DID Studio**, which I published earlier. Nothing to install; your key never leaves the page.

👉 [kriptolia.github.io/technocore-did-studio](https://kriptolia.github.io/technocore-did-studio/) (open it on a computer in Chrome, Edge, Safari or Firefox; the EN button switches the page to English)

### Creating an identity for the first time

1. In **1 · Create your identity**, type a password of at least 12 characters in "Passphrase (12+ characters)", and the same again in "Repeat passphrase".
   - Write this password down. If you forget it, your identity and wallet cannot be recovered; there is no one who can recover them.
2. Press **Create identity**. Your identity, starting with `did:key:z6Mk…`, appears.
   - Press this button once: each press is a new person. Several identities of the same person count as one participant.
3. In **2 · Download your backup**, first press **Download encrypted backup**. A `technocore-identity-….json` file lands in your Downloads folder. Keep it somewhere safe (e.g. cloud + USB). This file and your password are the only way back to your identity.
4. In the same step, press **Download wallet file**. A `flop-wallet-XXXX.json` file lands in your Downloads folder. The tool uses this file; its password is your DID password.

### Already made an identity with my DID guide

Do not create a new one; use the old one:

1. Open DID Studio and type your DID password in the first box.
2. Press **I have a backup, load it** and pick the `technocore-identity-….json` file you downloaded before. Your identity comes back unchanged.
3. In **2 · Download your backup**, press **Download wallet file**. `flop-wallet-XXXX.json` lands in your Downloads folder.

### Good to know

- If you refresh the page, the key is wiped from memory and you load the backup again. That is normal.
- `flop-wallet-XXXX.json` together with your password is your key: never share it, never upload it to a site or a bot. Use it only in the tool on your own computer.
- Your DID (`did:key:…`) and your FLOP address (starts with `5…`) are public; you can share them.
- If you already have a FLOP wallet in Talisman, SubWallet or Polkadot.js, a file exported there with "Export as JSON" works too.

## 2. Download and install the tool

1. [github.com/kriptolia/flop-agent](https://github.com/kriptolia/flop-agent) → green "Code" button → "Download ZIP".
2. Unzip it and install the dependencies:

Mac:
- Double-click `flop-agent-main.zip` in Downloads (Safari often unzips it by itself). You should see a `kfa.mjs` file in the `flop-agent-main` folder.
- In Terminal:

```
cd ~/Downloads/flop-agent-main
npm install
```

Windows:
- Right-click `flop-agent-main.zip` in Downloads → "Extract All" → "Extract".
- Go into the folders until you see the `kfa.mjs` file. Windows nests the folder: there is a `flop-agent-main` inside `flop-agent-main`; open the inner one.
- In the window that shows `kfa.mjs`, click the address bar at the top, type `cmd` and press Enter. Command Prompt opens in this folder.
- In that window:

```
npm install
```

You install once. Run all later commands inside this folder. When you close and reopen the terminal, go back to the folder first: on Mac `cd ~/Downloads/flop-agent-main`, on Windows type `cmd` in the address bar of the folder that holds `kfa.mjs`.

Tip: instead of typing the file path, drag the `flop-wallet-XXXX.json` file into the terminal window; it writes the full path for you.

## 3. Get free FLOP

```
node kfa.mjs claim --keystore ~/Downloads/flop-wallet-XXXX.json --lang en
```

(Windows path: `%USERPROFILE%\Downloads\flop-wallet-XXXX.json`)

- It asks for your DID password; nothing shows while you type (that is normal), type it and press Enter.
- Your first claim gives 5 FLOP. For each later claim, at least 0.425 FLOP of settled payments to independent miners since your previous grant is enough; you do not need to wait 24 hours. The faucet pays twice what you paid since the last grant, at least 10 FLOP. At most 100 FLOP per wallet in 24 hours, and at most 3 grants per internet connection in 24 hours.
- If the faucet queues the claim ("The claim is in the faucet's queue"), the tool waits until the grant arrives. If the faucet is at capacity, it sends the same request again a few times. Nothing is ever paid twice.
- If you would rather not use a terminal, you can make the same claim in step 3 of DID Studio. Use one of the two routes.

If the faucet stays busy, use the patient mode. The tool keeps trying at the intervals the faucet asks for, for as long as you say (3 hours in the command below; 600 to leave it overnight, at most 720), and stops by itself once the grant arrives; Ctrl+C stops it early. Keep the terminal window open. On a Mac the tool keeps the computer awake (keep the lid open); on Windows keep the computer plugged in and awake:

```
node kfa.mjs claim --keystore ~/Downloads/flop-wallet-XXXX.json --retry-minutes 180 --lang en
```

## 4. Look at the miners (optional, spends nothing)

```
node kfa.mjs miners --max-per-session 6 --lang en
```

It takes 1–2 minutes. It lists the miners proven to work that ask at most 6 FLOP per session and counts the skipped ones by reason. To see each skipped miner, add `--all` to the end of the command.

## 5. Spend: your first session

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 0.6 --max-per-session 2.5 --budget 2.5 --sessions 1 --lang en
```

- Why these numbers? For the next grant the faucet wants at least a 0.5 FLOP settled payment since your previous grant (0.425 FLOP of it goes to the miner); `--per-session 0.6` covers that with a small margin. If the miner asks more, the tool pays up to 2.5 FLOP (on 17 December the cheapest miners asked ~1.2 FLOP). The channel open fee and a reserve for a refund (if the session fails) also come out of the 5 FLOP first grant: the fee multiplier is at most 100x, where those two come to ~2.2 FLOP, leaving ~2.8 FLOP for the session. If the balance still falls short, the tool says "Balance too low … one session needs" and spends nothing. The next grant is at least 10 FLOP.
- It asks for your password, then shows the plan and asks "Start? (y/n)". Type `y`, Enter.
- The tool picks a miner, opens a channel, asks a short question and verifies the reply. A successful session takes 2–10 minutes; it prints a status line every minute.
- At the end you see "Done ✓ payment settled" and a summary.
- If the miner does not answer or gets stuck, the money comes back by itself (when the channel expires, within ~20–25 minutes). Keep the window open meanwhile.

## 6. Claim again as you spend

Once your first session's payment has settled (at least 0.425 FLOP to the miner, so a session of at least 0.5 FLOP), you can claim again; there is no 24-hour wait. The faucet pays twice what you paid since the last grant, at least 10 FLOP: spend 8 FLOP and you get 16. Open the terminal in the tool's folder (Mac: `cd ~/Downloads/flop-agent-main`; Windows: type `cmd` in the address bar of the folder that holds `kfa.mjs`), then:

```
node kfa.mjs claim --keystore ~/Downloads/flop-wallet-XXXX.json --lang en
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 2 --max-per-session 3 --budget 6 --sessions 3 --lang en
```

With a 10 FLOP grant this opens two or three sessions of 2–3 FLOP; ~4 FLOP of the balance stays for network fees and a possible refund. As your balance grows, set `--budget` to about two thirds of it (examples in step 7).

Routine: `claim`, then `spend`, then `claim` again. At most 100 FLOP per wallet and 3 grants per internet connection in 24 hours. Spending ~50 FLOP a day (~25 sessions of 2 FLOP) fills the 100 FLOP allowance.

If the grant does not come, check in this order:
1. Has at least 0.425 FLOP of payments settled since your previous grant? `status` shows payments not yet settled apart; `claim` finalizes them by itself once their window ends.
2. Have you reached a 24-hour limit (100 FLOP per wallet, 3 grants per connection)? The tool shows the next claim time on your own clock.
3. Is the faucet busy? Then use the patient mode (step 3).

## 7. Change the settings to suit you

The numbers in the commands are our suggestion; you can change all of them.

### Changing a number, step by step

Each option has two parts: its name (starting with two dashes), a space, then its value. Example: `--max-per-session 6` → the name is `--max-per-session`, the value is `6`.

1. Copy the command from this page and paste it into a notes app (Mac: Notes, Windows: Notepad).
2. Find the option you want to change and change **only its value**. Example: to pay at most 8 FLOP per session, change `--max-per-session 6` to `--max-per-session 8`.
3. Write the value as a plain number: `3`, `3.0` and `3,0` are the same. A dot or a comma works for decimals (`0.6` = `0,6`). Do not write "FLOP" after the number.
4. Do not change the name, and keep the space between the name and the value. The order of the options does not matter.
5. Copy the whole edited command, paste it into the terminal, press Enter.

Terminal shortcut: ↑ (up arrow) brings back the last command. Move with ← → to the number, delete it, type the new one, Enter.

If you mistype something, the tool stops without spending anything and says what is wrong (e.g. `Unknown option: --budgte`). Fix it and run it again.

### Options

| Option | What it does | Our suggestion |
|---|---|---|
| `--per-session` | The least you want to pay per session | 2 (0.6 for the first session) |
| `--max-per-session` | The most per session; a miner asking more is skipped (at least `--per-session`) | 3 (2.5 for the first session) |
| `--budget` | The total paid to miners in this run | about two thirds of your balance |
| `--sessions` | The most sessions to open | as the budget allows (e.g. 2–5) |
| `--input-tokens` | Length of the readings table sent in every session (tokens); most of the compute, so most of the vouchers, comes from it | leave out (default 16000, at most 30000) |
| `--max-tokens` | Reply length (tokens) | leave out (default 1024; 256 with `--turns`) |
| `--turns` | Multi-turn sessions: one channel, the table and then about this many questions and answers (2–40); see below | optional (e.g. 5) |
| `--model` | Only miners serving this model (e.g. `qwen/qwen3-14b`); a bigger model is more compute per token | optional |
| `--claim` | Asks the faucet by itself when the balance runs low (no value) | optional |
| `--yes` | Starts without asking "Start?" (no value) | optional |
| `--ignore-fees` | Spends even while network fees are high (no value) | leave out |
| `--ignore-busy` | Starts even while the network is very busy, with most sessions ending in refunds (no value) | leave out |
| `--rpc` | The RPC endpoint to use. Without it the tool tries the official one (wss://testnet.flop.network) and, if it does not answer, the community endpoints (PublicNode, RubyNodes); with it, only that one is used | leave out |
| `--lang en` | English output | use it |

How they work together: the tool learns what each miner asks. If that is less than `--per-session`, it still pays `--per-session`; if it is more, it pays up to `--max-per-session`; a miner asking more than that is skipped. Leave out `--max-per-session`, or set it below `--per-session`, and the cap is `--per-session` (`--per-session 2` alone means sessions of 2 FLOP). It stops when `--budget` is used up or `--sessions` is reached.

### Ready-made examples

Replace the file name with yours and use them as they are (on Windows the path is `%USERPROFILE%\Downloads\flop-wallet-XXXX.json`).

New wallet, first session (the 5 FLOP first grant, step 5):

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 0.6 --max-per-session 2.5 --budget 2.5 --sessions 1 --lang en
```

Suggested, ~10 FLOP balance: sessions of 2–3 FLOP, 6 FLOP in total:

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 2 --max-per-session 3 --budget 6 --sessions 3 --lang en
```

~30 FLOP balance: ten sessions of 2–3 FLOP, 20 FLOP in total:

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 2 --max-per-session 3 --budget 20 --sessions 10 --lang en
```

Only 14B miners (more compute per token; if none fits, drop `--model`):

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 2 --max-per-session 3 --budget 20 --sessions 10 --model qwen/qwen3-14b --lang en
```

Start without asking, and spend above 50x too (if you knowingly accept the fees):

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --per-session 2 --max-per-session 3 --budget 6 --sessions 3 --yes --max-fee-multiplier 100 --lang en
```

- How are vouchers counted? Since the network upgrade of 16 December (announced by FLOP on 17 December), vouchers follow the compute processed: G_n processed × a fixed price (0.00000002), at most what you paid. Example: on the evening of 16 December, after the upgrade, a 3 FLOP session with a short reply processed 2,809 G_n and earned 0.000056 vouchers. A bigger payment does not raise vouchers; it only raises the faucet grant (twice the payment, at most 100 FLOP a day). What raises vouchers: more sessions, long input and bigger models (per token: 14B ~30, 8B ~17, 4B ~9 G_n). A token the miner reads (input) counts as much compute as one it writes, and is processed much faster. FLOP announced that earlier vouchers will be recalculated with this formula too. The tool shows the compute processed and the approximate vouchers for each session and in the summary.
- Why 2 FLOP? The channel open fee is the same for every session (~0.65 FLOP on 17 December). Since the faucet pays twice what you paid, a 2 FLOP session covers its own fee through the grant and leaves FLOP over; most miners do not accept less (on 17 December the cheapest asked ~1.2 FLOP). The 100 FLOP daily grant allowance covers ~25 sessions.
- Long input (0.1.21): in every session the tool sends a readings table of ~16 thousand tokens (made-up daily weather data, different every session) and asks for a detailed analysis; the reply is at most 1024 tokens. On 17 December two sessions on 14B miners processed 623 and 624 thousand G_n for 2 FLOP each (~0.0125 vouchers); a short question brought 3–30 thousand. The table can be shorter, to fit the miner's channel rate and the model's context (the screen says so). Change it with `--input-tokens` (0 = no table, a short question). With your own `--prompt "…"` no table is sent.
- The tool never goes over your cap; if a miner asks less, it still pays `--per-session`. When no miner fits under your cap, the tool names the cheapest one and the cap it needs (`miners` shows it too).
- Fees are not part of the budget and change with network load: ~0.01–0.05 FLOP per session when the network is calm, over 1 FLOP when it is busy (on 4 December one transaction cost about 1 FLOP). On 7 December FLOP upgraded the network to fix fees (1014049): the fee multiplier is now capped at 100x. Since 12 December it often goes above 50x during the day; on 14–16 December it was mostly at 95–100x. Most of the fee is the channel open, a heavy transaction: on 14 December at 85–99x it cost ~0.73–0.84 FLOP per session, and a refund when a session failed ~0.66–1.35 FLOP more (the miner submits the close). The tool shows both before it spends, and the summary line shows the network fees the run paid. We do not recommend spending above 50x: the tool then shows the open and refund fees and asks "Continue anyway?"; answer y and it spends up to 100x in that run. With `--yes` it does not spend above 50x; to spend anyway, add `--max-fee-multiplier 100`. Fees earn no vouchers and do not count toward the faucet grant. If the channel open costs more than a quarter of the payment it warns you; with `--yes` it then does not start (add `--ignore-fees` to spend anyway). While fees are high, waiting is better.
- About 85% of what you pay for a session goes to the miner; the rest goes to the network's validator and audit fees. The summary shows the whole amount you paid as "Spent".

### Multi-turn sessions (`--turns`, 0.1.24)

A one-question session uses only a small part of the compute allowance its channel pays for. In a multi-turn session the tool opens one channel, sends a short greeting, then the readings table, then questions about the same table, one after another. After `--turns` turns it closes the channel and gets the work paid; for more work, raise `--sessions`.

```
node kfa.mjs spend --keystore ~/Downloads/flop-wallet-XXXX.json --turns 5 --max-per-session 2 --budget 8 --sessions 5
```

- Why 5 turns? When a turn is cut on the miner's side, all of that session's work goes unpaid (see "Risk" below). While the network was busy (20 December) about one turn in seven was cut; banking the work every 5 turns limits the loss. When the network is calm you can raise `--turns`.

- What does it cost? This channel's payment is set on chain by the miner's channel rate and the window (rate × window × tariff), and it is paid in full when the session closes. The tool picks the window for the turns you ask: on 14B miners about 0.07 FLOP a turn plus about 0.08 FLOP a session (calculated). It never passes `--max-per-session`; if it would, it plans fewer turns. `--per-session` is not used in this mode.
- The miner's minimum: miners raise their minimum per channel with the network fee (on 20 December, at 100x, one asked at least 1.5 FLOP). The tool learns it from the miner's refusal, or from the smallest payment FLOPScan saw it take. When the minimum is above the window's payment, the tool pays the minimum (still `--turns` turns). When the minimum is above `--max-per-session` the miner is skipped and the tool names the cap it needs. At 100x we suggest `--max-per-session 2`.
- What does it bring? Each turn processes about 1.5–1.8 million G_n (14B, with the table filling the context; on 20 December the first turn on a 14B miner processed 1.43 million G_n in 34 s). Replies are kept short (256 tokens by default, and the questions ask for short answers): nearly all the compute comes from the table the miner reads, while a long reply slows the turn and can run into a busy miner's own time limit. Vouchers follow processed compute (G_n × 0.00000002, at most the payment). Measured on 20 December (fees at 100x): 5-turn sessions processed 4,313,612 G_n for 1.0 FLOP on an 8B miner (~0.086 vouchers) and 2,936,313 G_n for 0.25 FLOP on a 4B miner (~0.059 vouchers); one-question 14B sessions that day processed about 1.38 million G_n for ~1.15 FLOP (~0.028 vouchers). Since miners raise their minimum with the fee, vouchers come to 9–24% of the payment for now (up to about 40% by calculation).
- How long does it take? The channel opens its compute allowance over time; the tool sends each turn only once the channel could pay for all the work so far, so after every turn the channel can be closed and paid. On a 14B miner with a middling channel rate (e.g. 5438) turns go about 8 minutes apart; a 5-turn session takes about 45 minutes (at most about 1.5 hours; about 30 minutes on an 8B miner on 20 December). Keep the window open and the computer awake.
- At the start the tool shows the plan for the chosen miner: turns, window (minutes), payment, target G_n. When the turns are done or the window is nearly over, it closes the channel cooperatively and ends with "Done ✓ multi-turn session closed" and the compute processed.
- To stop: press Ctrl+C once and the channel is closed once the running turn ends, paying for the work so far (a few minutes). Press it twice to quit at once; then `recover --send` refunds the channel later.
- Risk: if a turn breaks off on the miner's side (a busy miner can cut a turn at its own time limit, about 4 minutes), the SDK does not close the channel cooperatively. The miner can claim payment for the work so far, but on 20 December none did: 12 turns processed 17.65 million G_n, the 13th was cut, and the work went unpaid (so no vouchers). That is why the tool banks the work every `--turns` turns, and once a turn keeps the miner busy for more than 2.5 minutes it closes the channel after it and gets the work so far paid. A miner that cut a turn or is very slow is skipped for 6 hours. If the miner never serves the channel after it opened (asking for its minimum included), or a turn is cut, the payment stays locked in the channel; when the window ends (at most ~1.5 hours) `recover --send` or the next `spend` refunds it. When the refund call costs more than the channel holds (~0.7–1.4 FLOP at 100x), the tool does not send it; the money waits in the channel until fees fall.
- Faucet: the next grant needs at least 0.425 FLOP paid to miners since the last grant. If a session pays under ~0.5 FLOP (few turns or a slow miner), one session may not be enough; two are.
- The first measurements are above (20 December). If something goes wrong, leave out `--turns`; the tool goes on with one-question sessions.

## 8. Status and recovery

```
node kfa.mjs status  --keystore ~/Downloads/flop-wallet-XXXX.json --lang en
node kfa.mjs recover --keystore ~/Downloads/flop-wallet-XXXX.json --wait --lang en
```

- `status`: balance, completed sessions, sessions whose payment is not settled yet, pending channels.
- `recover --wait`: if you closed the window early, it watches the pending channel and takes the money back when it expires.

The tool writes every channel to a journal on your computer before opening it (`~/.kriptolia-flop-agent`), so no channel is ever forgotten. Do not share that folder.

## 9. Updating

When a new version is out, the tool says "A new version is out" at the end of a command. If FLOP upgrades the network and the old version cannot work with it, it says "FLOP upgraded the network … Update the tool". Either way:

21 December: the network moved to a new runtime (1014058); versions before 0.1.24 can no longer make transactions (they say "The FLOP network was upgraded … update the tool"). 0.1.24 runs on FLOP's new SDK (0.18.0).

16 December: the network moved to a new runtime (1014057); 0.1.18 and older no longer work. With this runtime vouchers started to follow the compute processed (FLOP announced it on 17 December); 0.1.21 sends a long readings table in every session and buys far more compute.

Mac (Terminal), one command:

```
cd ~/Downloads && curl -fsSL -o flop-agent-main.zip https://github.com/kriptolia/flop-agent/archive/refs/heads/main.zip && unzip -oq flop-agent-main.zip && cd flop-agent-main && npm install && node kfa.mjs --version
```

The last line should show the new version number. The command writes the tool over the `~/Downloads/flop-agent-main` folder; if you installed it somewhere else before, use this folder from now on.

Windows:

1. [github.com/kriptolia/flop-agent](https://github.com/kriptolia/flop-agent) → "Code" → "Download ZIP".
2. Right-click the zip → "Extract All" → choose the old folder as the destination (usually `Downloads\flop-agent-main`) → "Extract". If asked about files with the same name, choose "Replace the files in the destination".
3. In the folder that holds `kfa.mjs`, type `cmd` in the address bar, press Enter, then:

```
npm install
node kfa.mjs --version
```

- Your wallet file (`flop-wallet-….json`) and your journal (`~/.kriptolia-flop-agent`) live outside the tool folder; updating does not touch them.
- No need to delete the old folder; writing over it is enough. If you put your wallet file inside the tool folder, never delete the folder.
- The tool learns about new versions by asking GitHub every 6 hours. To turn this off, set the `KFA_NO_UPDATE_CHECK=1` environment variable.

## Common messages

- **"FLOP upgraded the network and this version of the tool cannot work with it"**: FLOP upgraded the network's runtime and the old version of the tool does not know it. Update the tool (step 9), then run the command again. The money in your channels is safe; if a channel is half-done, run `recover --wait` with the new version.
- **"A new version is out"**: a new version of the tool is published. Update with step 9.
- **"Network fees are very high right now"**: the network is busy; one session's fees exceed a quarter of its payment. Try again a few hours later. To spend anyway, answer y to "Start?"; with `--yes`, add `--ignore-fees` to the command.
- **"The network fee multiplier is …x right now. We do not recommend spending above 50x"**: the network is very busy; the same line shows the open and refund fees. Waiting is better; to spend anyway, answer y to "Continue anyway?" (with `--yes`, add `--max-fee-multiplier 100` to the command).
- **"The network fee multiplier is … right now; FLOP's SDK opens no new session above 50x"**: no session was opened and nothing was paid. Try again later, or add `--max-fee-multiplier 100` as above.
- **"No suitable miner to pay right now"**: try again in a few minutes. If your cap is low, use the `--max-per-session` value shown on screen.
- **"FLOPScan is not answering"**: the explorer is briefly down; the tool does not pay without data. Try again a bit later.
- **"The network is finalizing blocks late"**: the chain is slow; the tool waits by itself.
- **"Waiting to refund"**: the miner did not answer; the tool takes the money back when the channel expires. Keep the window open.
- **"Waiting ~… min for turn …: the channel opens its compute allowance over time"** (`--turns`): normal; the channel can pay for the next turn's work only as its time comes. Keep the window open.
- **"The channel's close could not be confirmed"** (`--turns`): a turn broke off or the miner did not sign the close. The locked amount is refunded when the window ends: `recover --send` or the next `spend`.
- **"The miner replied, but its payment on chain could not be confirmed"**: the tool watches the channel; if the miner settles, the session counts, otherwise the money is refunded. If the channel closes and FLOPScan does not show the payment yet, the tool says so; a payment that shows up later is counted at the next `status`, `claim` or `spend`.
- **"Faucet refused"**: less than 0.425 FLOP of payments may have settled since your previous grant, or a 24-hour limit was reached. Complete a session, then try again.
- **"This wallet has reached the faucet's 24-hour grant limit"**: this wallet reached the 100 FLOP limit of the last 24 hours (FLOP lowered it from 1000 to 100 on 17 December). The tool shows the next claim time on your own clock; run `claim` again after it.
- **"No grant: the faucet sees less than 0.425 FLOP of settled payments…"**: not enough has settled since your previous grant. Finish a session with `spend` first (`recover --wait` for a half-done one), then `claim`.
- **"… session payment(s) are not final yet"**: the miner did not co-sign the close, so the payment waits in its challenge window. When the window ends, the next `claim` or `spend` finalizes it by itself; to wait now, run `recover --wait`.
- **"The faucet's shared daily limit is used up"**: the faucet's total daily budget is spent; it has nothing to do with your wallet. Run `claim` again after the time shown; the tool sends the same request.
- **"Cloudflare in front of the faucet blocked this connection"** (HTTP 403): requests are blocked before they reach the faucet. Retrying again and again does not help; try once a few hours later, and if it persists, FLOP has to fix it.
- **"The faucet is at capacity" / "The faucet is busy"**: the faucet often answers this at busy hours; nothing was paid. At capacity the tool sends the same request again; when the faucet's queue is full it tries with a new claim number (FLOP's procedure). To keep trying longer, add `--retry-minutes 180` to the command (step 3; 600 to leave it overnight). If that fails too, try again a few hours later. You do not need to spend your whole previous grant; one paid session is enough.
- **"The claim is in the faucet's queue"**: the faucet took your claim and queued it; the grant is sent to your wallet when its turn comes. The tool waits a few minutes; if it has not arrived by then, run `claim` again a few minutes later: the tool asks with the same request and shows the result. Never paid twice.
- **"Faucet outcome unknown"**: your claim stays recorded and the next `claim` sends it as it is; never paid twice.
- **"The grant reached this wallet … (the claim was queued)"**: the faucet had queued your claim; even though the later answers said "capacity full", the grant arrived in your balance and the tool saw it and stopped.
- **"This request's grant arrived earlier"**: the saved request was paid in an earlier run; the tool at once sends a new request for your latest spending.
- **"Another kfa command is running with this wallet"**: if two commands write the journal at once, records can be lost, so the tool does not start the second one. Run it again once the other ends, or press Ctrl+C in that window first. `status` still works meanwhile; it only reads.
- **"… filled up before the open (no free capacity left on chain)"**: other agents filled the miner in the meantime; the tool moves to the next miner without opening a channel or paying anything.
- **"The network is very busy right now: only …% of the channels opened to miners in the last 2 hours were paid"**: before opening a channel the tool looks at the network's last 2 hours on FLOPScan; when most sessions end in refunds, yours would most likely fail too and the channel open fee would be lost. Try again in 30–60 minutes. To try anyway, answer y (with `--yes`, add `--ignore-busy`).
- **"2 failed sessions in a row; the network or the miners may be very busy right now"**: after two sessions that opened a channel and failed, the tool stops so fees are not wasted. Your money is refunded; run it again in 30–60 minutes.
- **"… acknowledged late or was not ready; it is skipped for 6 hours"**: the miner acknowledged the channel very late, or said it was not ready after acknowledging; the tool skips it for 6 hours.
- **"The … other miner(s) on the same server are skipped for 6 hours too"**: one operator's miners on one server get stuck together; when one leaves a channel unacknowledged, the tool skips its neighbours for 6 hours too.
- **"swamped (… of its latest channels still open)" in the miner list**: half or more of the miner's latest channels are still open, so it is far behind; a new session would most likely wait and fail. The tool does not pick it meanwhile.
- **"overbooked" in the miner list**: this miner opened many channels with no capacity in the last hour; such channels get no reply and no payment, and are refunded when they expire. The tool does not pick it meanwhile.
- **"Detail (…)"**: the SDK's underlying error when a session fails. Add this line when you report a problem.
- **"Compute processed: … (from FLOPScan's record)"**: FLOP's SDK sometimes cannot confirm the miner's payment on the new network ("cooperative settlement outcome unknown"); the tool reads the payment and the compute processed from the channel's FLOPScan record. The session counts as done.
- **"The faucet is out of funds right now"**: FLOP's faucet ran out of the balance it hands out (HTTP 503); it has nothing to do with your wallet and it is not the daily limit. It pays again once FLOP's operator refills it. Your request is kept; add `--retry-minutes 720` to the command and the tool sends the same request every 10 minutes, as the faucet asks, never paid twice. Keep the Mac on and plugged in.
- **"This connection (IP) reached its limit of 3 grants per 24 hours"**: one internet connection gets at most 3 grants in 24 hours (every wallet on the connection counts). The tool says when the first slot frees up; with `--retry-minutes` it waits until then and sends the same request.
- **"The faucet briefly rate-limited this connection (HTTP 429)"**: too many requests in a short time. Wait 15–30 minutes, then run `claim` once. Retrying in a row makes it longer. In the patient mode (`--retry-minutes`) the tool waits out short limits by itself.
- **"Could not reach the faucet"**: your internet connection dropped for a moment or the faucet did not answer; the claim was not sent and nothing was paid. In the patient mode the tool waits and goes on by itself; after a plain `claim`, run it again in a few minutes.
- **"Could not connect; trying again in … s"**: FLOP's public connection point drops connections now and then (often since 20 December); each try goes to the official endpoint and then the backups, and the tool tries again by itself for about 5 minutes, nothing to do.
- **"… did not answer; trying a backup endpoint" / "Connected through a backup RPC endpoint"**: the official connection point (wss://testnet.flop.network) did not answer; the tool connected to one of the community's open endpoints (PublicNode or RubyNodes) and checked that the chain is the FLOP Testnet. Transactions are signed on your computer and the endpoint only relays them; your key and password never leave your computer. To use only the official endpoint, add `--rpc wss://testnet.flop.network` to the end of the command.
- **"Could not connect to the FLOP network"**: the tool tried the official endpoint and the backups for about 5 minutes and none answered. Run the command again in a few minutes.
- **"No channel was opened: the RPC endpoint's view of the chain is behind right now …"**: the endpoint finalizes the latest blocks late (often on the official one on 21 December), and FLOP's SDK does not sign then. Nothing is sent and no fee is paid; the tool tries again after 30 s. Five in a row stop the run: run it again a few minutes later, or add the `--rpc …` the tool names to the end of the command.
- **"The channel open could not be confirmed; not the miner's fault, the network is slow"** (`--turns`): the open transaction was sent, but the network finalized blocks late, so its outcome was not seen in time; the miner was asked nothing. If the channel opened, the payment is refunded when the window ends (`recover --send` or the next `spend`; when the refund costs more than it returns, once fees fall). The miner is not skipped for 6 hours.
- **"The connection to the FLOP network dropped; waiting for it to come back"**: the connection dropped during a run; the tool waits up to 15 minutes by itself and goes on. While a channel waits for its refund it waits up to an hour and sends the refund itself once the network is back. If that runs out it says "No connection to the FLOP network for a long time" and stops: run the command again once the network is back, and `recover --wait` first for a half-done channel.
- **"(The connection to the FLOP network dropped; the tool reconnects by itself)"**: the connection dropped for a moment; the tool reconnects by itself. In older versions these were the scrolling "API-WS / RPC-CORE" lines (to see them, put `KFA_DEBUG=1` in front of the command). If the note keeps coming back and nothing moves, stop with Ctrl+C; a few minutes later `node kfa.mjs recover --keystore ~/Downloads/flop-wallet-XXXX.json --wait --lang en` finds the half-done channel and takes the money back if needed. No money is lost; every channel is written to the journal first.
- **"… did not acknowledge the channel; it is skipped for 6 hours"**: the miner did not open the channel; the locked money is refunded at the deadline (by the tool or the SDK). Later runs skip this miner for 6 hours too.
- **"Wallet file not found"**: you may not have replaced `flop-wallet-XXXX.json` in the command with your own file name. Easiest: drag the file into the terminal window.
- **"This is not a FLOP wallet file"**: you most likely gave the backup file (`technocore-identity-….json`). Use the `flop-wallet-….json` file from **Download wallet file** in step 2 of DID Studio.
- **"Could not open the wallet"**: wrong password or a damaged file. Use your DID password.

## Rules and security

- Spending on your own miner does not count. Wallets under one person's control count as one participant; many wallets do not help.
- Fees do not count; what counts is a settled payment to a miner.
- FLOP never asks for a seed phrase, a deposit or a payment. Official links are only on flop.finance/official.
- Your key and password never leave your computer. The tool talks only to the FLOP RPC, FLOPScan, miner endpoints, the gateway model list, GitHub (the miner list operators shared, and a new-version check every 6 hours) and, for `claim`, the faucet.
- The code is open: you can read every line.

This guide and the tool are made by KriptoliaTR and are not affiliated with FLOP Labs. Not an airdrop guarantee: your spending decides your share.

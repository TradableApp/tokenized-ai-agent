# Oracle — Base-testnet ROFL deploy + smoke-test runbook

**Goal:** deploy the oracle to **Base-testnet ROFL** and prove, with an automated smoke test
(`oracle/scripts/base-testnet-smoke.js`), that it answers dApp prompts with real Brain analysis
(`reasoning[]` + `sources[]`).

---

## 0. Topology (read first)
- **The ROFL TEE runs on Sapphire TESTNET** (`rofl.yaml` `base-testnet`:
  `network: testnet, paratime: sapphire`, app `rofl1qppl3qnsxzxz4el8uuyfr4fsjn30gpn2fy3ne8qs`,
  admin `oasis_testnet`). The oracle **inside** it listens to **Base Sepolia**
  (chainId 84532) contract events — EVM family → ECIES encryption (not Sapphire's
  protocol-level TEE encryption).
  For the fresh SENSE pair the oracle runs on the `base-mainnet` app instead (a Sapphire mainnet
  machine, the `*:sepolia-on-mainnet` scripts; see "A fresh pair on the `base-mainnet` app, in
  order"). Do not boot the `base-testnet` app on that pair: the first app that boots on a pair
  publishes its key on the agent, and another app gets another signer and another key. §3
  Phase A is the procedure for a pair served by the `base-testnet` app.
- **Contracts:** a fresh agent and escrow pair on Base Sepolia, deployed from the current
  contracts in the order of [§1.2](#12-fresh-pair-in-order). Its addresses and the fee token's
  are filled on deploy day.
- **Cloud SQL:** the oracle reads the **same** warm cache as the social body —
  the Cloud SQL instance (name and address are in the operator's private notes), DB `senseai`,
  connected as its own role `senseai_oracle`, not core's `senseai` (§12).
  Per-deployment mTLS cert `rofl-oracle-base-testnet` (distinct from the social
  body's `rofl-testnet`); minted by the init script.

---

## 1. Wallets & currencies (the important part)

Three wallets, plus the oracle's own address, which the ROFL key service makes.

| Wallet | Address | Role | Currency it needs | Status / source |
|---|---|---|---|---|
| **Oasis testnet** (`oasis_testnet`) | (your oasis CLI account) | **ROFL admin** — signs `rofl:update` / `rofl:deploy` on Sapphire testnet + rents the TEE machine | **Sapphire testnet ROSE (TEST)** — gas + `playground_short` rental (5 TEST/hr) | Top up from the **Oasis testnet faucet** (a few TEST for a couple of hours). |
| **Tradable Deploy Wallet** | `0x0DEC482E804965F53da3d7094c5E0fd8B3dA9a12` | **Deploys the pair and owns both proxies until the handover.** It does **not** run the oracle on Base Sepolia: there the oracle's signing key and its encryption key both come from the ROFL key service (`oracle/src/oracleKeys.js`; `PRIVATE_KEY` must not be set), and the oracle prints its own address at start-up (`[OracleKeys] mode=rofl … signer=0x…`). The deploy wallet was given the oracle role at deployment. Before the handover the owner moves the role to the oracle's own address and only then removes the deploy wallet's, in the order in [§1.1](#11-moving-the-oracle-role-to-the-rofl-signer-in-this-order). Never publish an encryption key from it. | **Base Sepolia ETH** (owner transactions) | Check its balance before deploy day. |
| **Test / user wallet** — Tradable Test User (MetaMask) | `0x971c5a2058eecEd3D3C177A9bFdA7ddFafDe8057` | **Submits the prompt** — `approve` → `setSpendingLimit` → `initiatePrompt` (3 txs). | **Base Sepolia ETH** (gas ×3) + the pair's **fee token** (at least the escrow's `promptFee()`) | Export its MetaMask private key for `SMOKE_PRIVATE_KEY` at run time. |

The oracle's own address (printed at start-up) pays the answer gas and must hold Base Sepolia ETH
too. Check every balance before deploy day.

The **only** run-time input from you: the Test User wallet's **private key** (MetaMask → Account details → Show private key) passed as `SMOKE_PRIVATE_KEY`.

**Do we need the deployment wallet?** Only as the owner (until the handover). It is not the oracle: the oracle answers from the address the ROFL key service gives it, which is the one that needs Base Sepolia ETH for answer gas. Do not keep the deploy wallet's oracle role for the oracle's sake; it is removed before the handover, and only after the oracle's own address holds the role (§1.1).

### 1.1 Moving the oracle role to the ROFL signer (in this order)

Every other mention in this runbook of removing the deploy wallet's role points here, and the
admin rehearsal's own note about the removal names this order. Do the steps in order, and do not go on from a step that did not check out.
All of them are owner calls or reads on the agent (`EVMAIAgent` above), sent before the
handover: once ownership is with the Safe, only the Safe can add or remove an oracle.

What the contract allows, and why the order matters:

- **Several addresses can hold the role at once.** `addOracle` does not take the role from
  anyone, so the signer can be added while the deploy wallet still holds it, and a prompt in
  flight during the overlap can be answered by either. Adding an address that already holds the
  role grants nothing and emits no `RoleGranted`; removing one that does not hold it revokes
  nothing and emits no `RoleRevoked` (that is how a mistyped address shows). Only on a pair
  upgraded from the single-oracle version: the first `addOracle` also clears that version's
  stored oracle address. A freshly deployed pair has none.
- **Only an address with the role can answer** (`submitAnswer` is oracle only). If the deploy
  wallet's role is removed before the signer's is granted, the agent has no oracle the ROFL
  oracle can answer as: users' prompts are paid (the fee is held by the escrow) and not
  answered. The oracle does not send answers that would be refused: it waits at its role gate
  (`oracle/src/oracleRoleGate.js`), pages "CRITICAL: Oracle Not Authorized" (and hourly "Still
  Not Authorized"), and answers the prompts it kept once the role is granted. Meanwhile users
  can still cancel a prompt and claim the refund once it is an hour old (neither needs the
  oracle). Removing the last oracle is allowed by the contract, so nothing stops this mistake
  but this order.
- **The encryption key publisher.** If the deploy wallet is the agent's
  `oracleEncryptionKeyPublisher` (a key was published from it by hand), removing its role in
  step 5 also withdraws that key, and while it holds the role and the key no other oracle can
  publish a different key (`EncryptionKeyHeldByAnotherOracle`): the oracle then pages "CRITICAL:
  Oracle Encryption Key Not Published" naming the deploy wallet, and a client that checks the
  agent's key before a paid send refuses to send while it differs. Neither changes the order:
  once step 5 withdraws the key, the oracle publishes its own on its next check (at most five
  minutes). See the `signerIsOracle` row under Lessons learned for what the rehearsal then says.
- **A publish that is not mined.** The oracle waits two minutes for the publish's receipt, then
  pages and carries on. The transaction keeps its nonce while it is pending, so the answers the
  oracle sends after it wait behind it until it is mined or dropped. If the page says the receipt
  did not come and answers stop landing, look at the oracle address's pending transactions on
  the explorer: the page clears by itself once the publish is mined. A publish that is mined and
  reverts is paged as `reverted`, or names the other oracle when one published first.

The reads and owner calls below use the Hardhat console on the agent's network. Name the network's
settings file when you open it, as the package scripts do: the console signs with the `PRIVATE_KEY`
of that file (the deploy wallet, the same account the admin rehearsal uses).

```bash
# Base Sepolia
ENV_FILE=.env.base-testnet bunx hardhat console --network baseSepolia
# Base mainnet
ENV_FILE=.env.base-mainnet bunx hardhat console --network base
```

`hardhat.config.js` reads the root `.env` first and then the file `ENV_FILE` names, whose values
win. Without `ENV_FILE` only the root `.env` and the shell are read, and with no `PRIVATE_KEY` in
either the console opens with no signer and no owner call can be sent. Measured on Base Sepolia on
2026-12-28, on a machine whose root `.env` holds no `PRIVATE_KEY`: without `ENV_FILE`,
`ethers.getSigners()` was empty; with `ENV_FILE=.env.base-testnet` the signer was the deploy
wallet. The mainnet line follows from the same configuration and has not been run.

```js
const agent = await ethers.getContractAt("EVMAIAgent", "<agent address>")
```

Before step 2, and in every console opened to send an owner call, check that it signs as the owner:
`(await ethers.getSigners())[0].address` must equal `await agent.owner()`. If that line throws
`Cannot read properties of undefined (reading 'address')` there is no signer, and nothing is sent:
stop, leave the console and open it again with `ENV_FILE`. If it prints another address, stop too.

0. **Find who answers today.** If prompts are being answered on this pair, take the latest
   answer's `submitAnswer` transaction and read its sender. Two cases change what follows:
   - **The sender is the deploy wallet.** The running oracle image is from before the ROFL
     keys: it prints no `[OracleKeys]` line and answers from an operator key. Deploying the
     current image (with no `PRIVATE_KEY` secret; the oracle refuses to start with one) changes
     the address the oracle answers from, and that address is made inside the TEE, so it cannot
     be known or granted in advance. From the moment the new image starts until step 2 is mined
     nothing is answered: prompts sent then wait at the oracle's role gate, or can be refunded
     once an hour old. Do steps 1 to 3 straight after the deploy, at a quiet
     time, then go on with steps 4 and 5 in the same session.
   - **The sender is already the oracle's own address** (`await agent.isOracle("<signer>")`
     prints `true`). Skip step 2: granting again grants nothing and its receipt carries no
     `RoleGranted`. Go on from step 3.
1. **Read the oracle's own address.** From the oracle's start-up line in the machine logs
   (§5): `[OracleKeys] mode=rofl app=… signer=0x… encryptionKey=0x…`. That `signer=` address is
   the one the oracle answers from (made by the ROFL key service; not the deploy wallet). Call
   it `<signer>`. While `<signer>` does not hold the role, the same logs carry "CRITICAL: Oracle
   Not Authorized" naming the `addOracle` call; that is expected until step 2. The
   `encryptionKey=` on that line is the key prompts must be encrypted to: if it differs from the
   key the dApp build names (`VITE_ORACLE_PUBLIC_KEY`) or the smoke test uses
   (`SMOKE_ORACLE_PUBLIC_KEY`), update both before users prompt. After a fresh pair it always
   differs: the key service derives both keys from the agent's address
   (`keyIdsFor` in `oracle/src/oracleKeys.js`). A prompt encrypted to another key is paid and
   cannot be answered.
2. **Grant it the role.** `await (await agent.addOracle("<signer>")).wait()` — the receipt
   carries `RoleGranted` for `<signer>` (none if it already held the role; see step 0). Once the
   oracle sees the role (its recheck is every 30 s) it publishes its encryption key on the agent
   from `<signer>`, which needs Base Sepolia ETH for that transaction too: the logs show
   `[OracleKey] Published the encryption key on 0x…`, and `await agent.oracleEncryptionKey()`
   then prints the `encryptionKey=` of step 1. A start-up that already holds the role publishes
   before it handles any event. If it cannot, it pages "CRITICAL: Oracle Encryption Key Not
   Published" with the reason, keeps answering, and tries again every five minutes.
3. **Check it holds the role.** `await agent.isOracle("<signer>")` must print `true`. If it does
   not, stop: do not remove anything.
4. **See one prompt answered by it.** Send one test prompt (the smoke test, §6, is one) and wait
   for its answer. The smoke test prints the sender itself, in its line beginning
   `oracle 0x…: nonces`; that address must be `<signer>`. To read it from the chain instead, take
   `prompts[0].answerTxHash` from `smoke-metrics.json` (not `submitTxHash`, which is the user's
   own prompt; `answerTxHash` is empty when the smoke could not read the answer's transaction)
   and check `(await ethers.provider.getTransaction("<answerTxHash>")).from`. If no answer comes, or it
   came from another address, stop and find out why before going on.
5. **Only then remove the deploy wallet's role.**
   `await (await agent.removeOracle("<deploy wallet>")).wait()` — the receipt carries
   `RoleRevoked`; none means the address was mistyped. Then
   `await agent.isOracle("<deploy wallet>")` must print `false`, and
   `await agent.isOracle("<signer>")` must still print `true`.

Two checks repeat this from outside, and are worth setting:

- **Admin rehearsal:** set `REHEARSAL_ORACLE_ADDRESS=<signer>` and start a forward run only
  after step 3. The forward run records whether that address holds the role, and on a live
  network refuses it if it is the account the script signs with. The confirm phase fails if
  that address's role differs from what the snapshot recorded, and, on a live network, while
  the signing account (the deploy wallet) still holds its own. A resumed run uses the address in
  its snapshot, not the setting: an unconfirmed snapshot taken before step 2 recorded `<signer>`
  without the role, so its confirm phase fails on `oracleAuthorized` once step 2 has landed.
  Move that snapshot aside (keep it: it holds the values from before the rehearsal).
- **e2e stack check (`sense-ai-e2e`, `docs/TESTNET_RUN.md`):** set
  `TESTNET_ORACLE_SIGNER_ADDRESS=<signer>` and `TESTNET_DEPLOY_WALLET_ADDRESS=<deploy wallet>`.
  The wiring probe then asks the agent that the signer holds the role and that the deploy wallet
  does not; an unset one is reported as not checked, never as a pass. It fails on the deploy
  wallet until step 5 is done, so run it after step 5.

### 1.2 Fresh pair, in order

A fresh pair is a new agent and escrow, deployed with `DEPLOY_MODE=fresh`. Do the steps in order,
and do not go on from a step that did not check out. The scripts named below refuse out of order
where they can; the rest of the order is this list. Steps 0, 4, 8a and 9a cover the fee token
when it is SenseToken (from the `sense-contracts` repository); an ordinary token needs only its
address and symbol in step 1. Whichever it is, the fee token must deliver exactly the amount
transferred: the escrow accounts for the amount it asked for, so a token that takes a fee on
transfer or whose balances rebase is not supported.

0. **The fee token, when it is new** (in `sense-contracts`, see its README "Deploying"): its
   `ENV_FILE` sets `TOKEN_NAME`, `TOKEN_SYMBOL`, `INITIAL_SUPPLY` (the whole supply in base units,
   at least one whole token; it is minted once, to the owner, and cannot be undone) and
   `OWNER_ADDRESS`. Run `bun run deploy:testnet` (mainnet: `DEPLOY_MAINNET_CONFIRMED=1 bun run
   deploy:mainnet`); it prints `SenseToken proxy: <address>` and then verifies the source. Commit
   the upgrades manifest it wrote in that repository (`.openzeppelin/base-sepolia.json`, on
   mainnet `.openzeppelin/base.json`): a later upgrade of the token checks its storage layout
   against it. The proxy address is `TOKEN_CONTRACT_ADDRESS` below and `TOKEN_SYMBOL` is
   `EXPECTED_FEE_TOKEN_SYMBOL`.
1. **Settings, in the network's `ENV_FILE`** (for example `.env.base-testnet`):
   `DEPLOY_MODE=fresh`; `AI_AGENT_CONTRACT_ADDRESS` and `AI_AGENT_ESCROW_CONTRACT_ADDRESS` empty;
   `TOKEN_CONTRACT_ADDRESS`; `TREASURY_ADDRESS`; `EXPECTED_FEE_TOKEN_SYMBOL` (the token's symbol);
   `DOMAIN`; the four fees `INITIAL_PROMPT_FEE`, `INITIAL_CANCELLATION_FEE`,
   `INITIAL_METADATA_FEE` and `INITIAL_BRANCH_FEE`, each in wei of the fee token as decimal digits
   only (one token of 18 decimals is `1000000000000000000`; a point, sign, exponent or `0x` is
   refused); and `ORACLE_ADDRESS` and `ANSWER_TX_HASH` empty. On a live network a fresh pair
   refuses a set `ORACLE_ADDRESS` wherever it is set (this file, the root `.env` or the shell),
   before anything is sent: the oracle's signer is derived from the new agent's address, so an
   address set before the deploy can only be another pair's signer (most often the last pair's,
   left in the file by its hand-over). The deploy wallet is the first oracle, and step 6 moves the
   role. Only a local network takes `ORACLE_ADDRESS` as the first oracle. The mode and the two
   pair addresses are read from `ENV_FILE` alone on every EVM network, and for a fresh pair on a
   live network so is every other setting in this step: the deploy refuses one that the root
   `.env` or the shell sets while the file leaves it out, so a value left out of the file cannot
   come from the root file. When the file sets one, the file's value is used: Hardhat loads the
   file over the shell, so a value typed before the command is replaced by the file's line without
   notice, and the place to change a setting is the file. `DRY_RUN` and `DEPLOY_MAINNET_CONFIRMED`
   are the other way round: they are read from what is typed before the command alone, and a line
   for either in this file or the root `.env` that contradicts what was typed (set when nothing
   was typed, or set otherwise) stops the deploy before anything is sent, so a dry run cannot
   become a real deploy and the mainnet confirmation cannot come from a file. `fresh` refuses
   either pair address; `upgrade` needs both and reads none of the other settings. On a live
   network a fresh pair needs `TREASURY_ADDRESS`, `EXPECTED_FEE_TOKEN_SYMBOL`, `DOMAIN` and the
   four fees;
   only a local network falls back to the deploy wallet as treasury and to default fees (1, 0.1,
   0.1 and 0.5 tokens), and takes these settings from the root `.env` as well as the file.
2. **Dry run, then deploy:** first `bun run deploy:base-testnet:dry` (mainnet: `bun run
   deploy:base-mainnet:dry`, which needs no confirm). It runs every check, reads the token (a
   contract at the address, its symbol against `EXPECTED_FEE_TOKEN_SYMBOL`, its decimals) and
   refuses on any difference, prints the plan and sends nothing. The plan names the deploy
   wallet, the token with its symbol and decimals, the treasury, the first oracle, the domain, and
   each fee in wei and in whole tokens. Check every line, the fees above all: no fee is refused
   for its size, so a fee off by a power of ten shows only here. Then `bun run deploy:base-testnet`
   (mainnet: `DEPLOY_MAINNET_CONFIRMED=1 bun run deploy:base-mainnet`), which makes the same checks,
   prints the same plan and sends it. After the deploy it reads the pair back at the block that
   mined the link (it waits until the node answering has that block and, on a live network,
   reads again after a failed or differing read, a few times, before it gives up: a public RPC is
   load-balanced, and a node one block behind would otherwise report a correct pair as unlinked)
   and fails, naming each difference, unless `agent.aiAgentEscrow()` is
   the new escrow, `escrow.evmAIAgent()` the new agent, `escrow.ableToken()` the token,
   `escrow.treasury()` the treasury, the deploy wallet owns both, the deploy wallet holds the
   oracle role, the four fees are the planned ones, and `token.symbol()` is
   `EXPECTED_FEE_TOKEN_SYMBOL`. A read-back that found a difference leaves deployed contracts:
   point nothing at them, fix the setting, deploy again. One that could not read at all names the
   addresses and the link block: read the pair at that block yourself before deploying again. On
   a live network the deploy wallet is always the first oracle (the signer is derived from the
   agent's address, so it cannot exist before the deploy), and the script prints the hand-over
   commands of step 6.
3. **Record the pair:** in `ENV_FILE` set the two addresses it printed and `DEPLOY_MODE=upgrade`
   (the deploy prints this line), so a second run upgrades this pair and never deploys another
   beside it. Then commit the upgrades manifest the deploy wrote in this repository
   (`.openzeppelin/base-sepolia.json`, on mainnet `.openzeppelin/base.json`; `.gitignore` ignores
   only the local networks' files): it records the new proxies, their implementations and storage
   layouts, and a later `DEPLOY_MODE=upgrade` from another checkout needs it to find and check
   them.
4. **List the escrow and the treasury on the fee token** (a token that moves only to or from
   addresses its owner has listed; an ordinary token needs nothing, and the script says so):
   `bun run list-fee-token-exempt:base-testnet`. On a live network it reads the agent, escrow,
   token and `EXPECTED_FEE_TOKEN_SYMBOL` from `ENV_FILE` alone (all four are required) and prints
   the network, agent, escrow and token before it reads anything. It checks that
   `escrow.ableToken()` is the token and that the token's symbol is `EXPECTED_FEE_TOKEN_SYMBOL`,
   lists whichever of the two is not listed, and reads both back. An account that is the token's
   owner is listed by name on every run, since `isTransferExempt` is true for the owner and the
   by-name list cannot be read, so it stays listed when ownership moves (see the exempt-list rules
   below); a second run therefore sends one transaction for an owner-treasury and none otherwise. A token whose symbol is `SENSE`
   (a token that keeps a list) but that answers as one with no list is refused, with or without
   `--check`: it is not the token it says it is. When the signer is not
   the token's owner (the Safe owns it on mainnet) it sends nothing and prints the calls as Safe
   Transaction Builder JSON: save it as a file, load it in the owner Safe's Transaction Builder,
   simulate, execute. On that path an owner-treasury is in the printed batch every time. Then `bun run
   list-fee-token-exempt:base-testnet --check`, which only reads and fails while either is
   unlisted (run it again on run day). It passes an owner-treasury as exempt by ownership and says
   its listing by name cannot be read, so run the listing itself, not only `--check`, before the
   token's ownership moves (step 8a).
   On a test network the e2e runner pays its test accounts from a funding account of its own
   (`TESTNET_TREASURY_ADDRESS` in `sense-ai-e2e`), which the script does not list: unless it is the
   token's owner, the owner lists it too with `setTransferExempt(<funding account>, true)`. The
   runner's wiring probe refuses a run while it is not listed.
5. **Start the oracle on the new pair before the dApp moves to it.** Point the oracle's settings
   at the new addresses and deploy it (§3). With no stored cursor for a pair (always the case for
   a new agent: cursors are kept per chain and contract) the oracle looks back the escrow's
   one-hour refund window from the head at start-up, so a prompt sent to the new pair more than
   an hour before the oracle starts is not answered; its user can refund it. Have the oracle up
   and its first catch-up finished (the log line `Oracle is running and listening for new events
   from block …`) before the dApp build that names the new pair is deployed (step 9): with no
   stored cursor it scans that one-hour window first, about 18,000 blocks on Base Sepolia, about
   1,800 log queries at the `EVENT_BATCH_SIZE=10` that `compose.base-testnet.yaml` sets. If an old pair is still answered, close and drain it first (see
   "Moving prompts to a new agent and escrow" under Lessons learned).
6. **Move the oracle role off the deploy wallet**, in the order of §1.1, with the script. On a live
   network it reads the agent, escrow and token from `ENV_FILE` alone (all three are required) and
   prints them before it reads anything. `ORACLE_ADDRESS` and `ANSWER_TX_HASH` are set in
   `ENV_FILE` too, never typed before the command: Hardhat loads `ENV_FILE` over the shell, so a
   typed value would be replaced by the file's line (the template's empty `ORACLE_ADDRESS=`
   included). The script reads both from `ENV_FILE` alone and refuses, before it reads anything,
   a typed value that is not the file's, one only the root `.env` sets, or an empty one, naming the
   setting and the file and never printing the value:
   - In `ENV_FILE` set `ORACLE_ADDRESS=<signer>` (from the oracle's `[OracleKeys] … signer=`
     start-up line), then `bun run authorize-oracle:base-testnet grant`. It adds that signer and
     checks `isOracle`, refuses an `ORACLE_ADDRESS` that is the signing wallet, and sends nothing
     when the role is held. (Setting it now changes no deploy: the file is in `upgrade` mode since
     step 3, and an upgrade does not use `ORACLE_ADDRESS`; it only refuses one that is not an
     address.)
   - Give the smoke wallet the fee token first: a new token's whole supply is with its owner, and
     the prompt pays the prompt fee. Send it enough from the token's owner, or from the treasury
     once it is listed (step 4); on mainnet, where the Safe may own the token, that is a Safe
     transaction to plan for this point. Then send one prompt (the smoke test, §6, with the new
     pair's `SMOKE_*`, including `SMOKE_ORACLE_PUBLIC_KEY` set to the new pair's `encryptionKey=`)
     and take its answer's transaction hash (`answerTxHash` in `smoke-metrics.json`). This is the pair's first prompt:
     a fresh agent counts message ids from 0 (conversation ids from 1), so the smoke prompt takes
     message id 0 and its answer 1. Keep it first: no user's prompt is sent to the pair before the
     dApp points at it (step 9), so id 0 always belongs to this operator prompt.
   - In `ENV_FILE` set `ANSWER_TX_HASH=<answer tx>`, then `bun run authorize-oracle:base-testnet
     retire-deployer`. It removes the deploy wallet's role only when `<signer>` holds the role and
     the hash is a successful `submitAnswer` to this agent sent by `<signer>`; then
     `isOracle(<deploy wallet>)` must be false and `isOracle(<signer>)` still true.
   - Then empty `ORACLE_ADDRESS` and `ANSWER_TX_HASH` in `ENV_FILE` again (the deploy prints this
     as its last hand-over step): the next fresh deploy on this network refuses a set
     `ORACLE_ADDRESS`.
   - Check who holds the role. The agent cannot list its oracles, so read its role events: on the
     block explorer's Events tab for the agent proxy, `RoleGranted` and `RoleRevoked` whose `role` is
     `ORACLE_ROLE` (`keccak256("ORACLE_ROLE")`, which the agent's `ORACLE_ROLE()` getter returns). On a fresh pair there are exactly two grants, the deploy wallet's (in
     the deploy) and `<signer>`'s (from `grant`), and one revoke, the deploy wallet's. Any other
     grant names an address that still answers for this pair until the owner removes it with
     `removeOracle`. (A free-tier RPC caps `eth_getLogs` to a few blocks, so read them on the
     explorer rather than through the RPC.)
   Both phases are owner calls and refuse once the agent's owner is not the signing wallet: after
   the handover the Safe sends `addOracle` / `removeOracle` itself. On Base mainnet either phase
   needs `DEPLOY_MAINNET_CONFIRMED=1` typed before the command; a line for it in `ENV_FILE` or the
   root `.env` is refused.
7. **Never call `migrateOracleRole` on a fresh pair.** It is `reinitializer(2)`
   (`contracts/EVMAIAgent.sol`) and exists only for a pair upgraded from the single-oracle
   version; on a fresh pair it grants nothing and uses up version 2, which a later upgrade's own
   `reinitializer(2)` would then be refused. The deploy script calls it only on an upgrade whose
   agent still stores the old oracle. Never publish an encryption key from the deploy wallet.
8. **Fees:** on a live network there are no default fees: the four `INITIAL_*_FEE` settings are
   required (step 1), shown in step 2's plan and checked by the read-back. Change them with the
   escrow's setters only when they should differ from that. (Only a local network falls back to
   default fees.)
   8a. **Hand ownership to the Safe**, once step 6 is done and before the dApp build is published
   (step 9): after it, only the Safe can list on the token (if it owns it), change oracles or
   fees. When the deploy wallet owns the fee token, first move the supply it still holds to the
   treasury (listed by name in step 4): after the handover the old owner is no longer exempt and
   can send only to a listed address. Then `transferOwnership(<Safe>)` from the owner (in the
   console of §1.1, opened with the network's `ENV_FILE`, after its signer check) and
   `acceptOwnership()` from the Safe; the owner's exemption moves with it.
9. **Point everything else at the new pair, in this order.** Every setting below changes with a
   fresh pair, whether or not the token changed.
   - **The subgraph first**, as a deployment of its own (its fee record is one per subgraph): in
     `sense-ai-subgraph`, `config/base-testnet.json` or `config/base-mainnet.json` takes the agent
     and escrow addresses and, for each, a `startBlock` no later than the block that created it,
     which Basescan shows as the contract's creation transaction, so the events of the deploy
     itself are indexed; the mainnet deploy refuses the file's placeholders. Deploy it and wait
     until it has synced to the chain's head before the next step: a dApp build that points at a
     subgraph still behind shows users an empty or partial history.
     Deploy the new version to Studio and let it sync, but publish it to the network (which
     repoints the gateway URL the hosted build reads) only right before the new dApp build is
     deployed, in the same sitting; or build the new dApp against the new version's own versioned
     Studio URL first. A hosted build for the old pair that reads the new pair's index stores the
     new pair's conversations under the old agent. A new version deployed to Studio moves the
     Studio `latest` query URL at once, so a hosted build reads a versioned Studio URL or the
     gateway URL, never `latest`.
   - **Then the dApp build**, published only once that subgraph is synced. Its settings for the
     pair: `VITE_AGENT_CONTRACT_ADDRESS`, `VITE_ESCROW_CONTRACT_ADDRESS` and
     `VITE_TOKEN_CONTRACT_ADDRESS`; `VITE_ORACLE_PUBLIC_KEY`, the `encryptionKey=` on the oracle's
     `[OracleKeys]` start-up line when it runs on the new pair (§1.1 step 1; the key is derived
     from the agent's address, so the old pair's key is always stale: a prompt encrypted to it is
     paid on the new pair and the oracle cannot read it, so it waits unanswered until it is
     refunded); `VITE_THE_GRAPH_API_URL`, the query URL of the new pair's subgraph deployment (the
     old one indexes the old pair: its conversations would be read into the new pair's store, and
     the new pair's answers would never appear; the `sense-ai-e2e` testnet settings sync writes
     this setting into the dApp's testnet settings from its own `TESTNET_GRAPH_URL_DAPP`, so on a
     machine that runs that sync, set the URL there, as its `docs/TESTNET_RUN.md` says, or a
     value set by hand is replaced at the next sync); and `VITE_REASONING_STREAM_URL`, when the build
     shows the live reasoning stream, the stream of the oracle that serves the new pair. The dApp
     keeps one local database per agent (`SenseAI:<chainId>:<agent address>`), so a user's first
     visit on the new build starts a new local store and syncs the new pair's history; the old
     pair's conversations are not shown by it. A build also stops unless `VITE_CHAIN_ID` and
     `VITE_FEE_TOKEN` (exactly `SENSE` or `ABLE`) are set, and `VITE_PAYLOAD_MIRROR_URL` names the
     network's payload mirror (§9) when one is used. `VITE_CHAIN_RPC_URL` is the chain RPC every
     open tab reads through: the dApp's live state poll (two `eth_call`s every 2 s per tab), its
     fee token check and its oracle key check. On Base mainnet set it to a keyed endpoint, not the
     public one. The URL is in the published bundle, so use a key the provider limits to the
     site's domain where it offers that.
     Two things come before the build is published. The oracle has published its encryption key
     on the new agent (`oracleEncryptionKey()` on the agent is not empty; it publishes at start,
     once its own address holds the oracle role, §1.1): the dApp reads that key from the chain
     and keeps prompts, branches, renames and deletes closed until it equals
     `VITE_ORACLE_PUBLIC_KEY`. And the Firebase functions and rules the build calls (answer
     ratings, the prompts switch) are deployed to the build's project: a build published before
     them cannot save or read a rating. They come from the `Tradable` repository, not from the
     dApp's `firebase.json`, which deploys hosting only: the `submitAiFeedback` callable
     (`firebase deploy --only functions:default:submitAiFeedback`) and `firestore.rules`
     (`firebase deploy --only firestore:rules`). Both projects are deployed from the `dev`
     branch, which is that repository's default branch and the only one that carries the SenseAI
     rules and callable (its `prod` and `staging` branches do not; it has no `main`): the testnet
     build's project (`--project local`) from its head, the mainnet build's (`--project prod`)
     from one named commit of it, checked out on its own, with only the two targets above and
     nothing else in the command. Deploy from a clean checkout: `firebase deploy` publishes the
     rules file as it is on disk, so a checkout that is behind publishes old rules. The rules
     file is published whole, so before the production deploy read the rules released on the
     production project and compare them with the commit's `firestore.rules`: every difference
     is then published, the ones that have nothing to do with SenseAI included, and each must be
     one that is meant. Record the commit with the deploy. Read
     the deployed rules back before publishing a build. The build also calls two functions of
     that repository that are not among those two targets, `getRequestIP` and `fireSendGridEmail`
     (the feedback and support forms): check that both are live on the build's project (on
     mainnet, `--project prod`) before publishing.
     On Base mainnet, prompts stay closed until the published site has been checked. A new agent
     has no switch document, which the dApp reads as open, so before the build is published the
     owner closes the new agent's switch with the harness repository's script, in `sense-ai-e2e`:
     `scripts/prompts-switch.sh close --project <production Firebase project id> --chain 8453 --agent <new agent> --reason maintenance --yes`.
     Then the owner publishes the build, runs `scripts/testnet/verify-stack.sh --network mainnet`
     there (its `docs/MAINNET_CHECK.md` says what it reads) and goes on only when it exits 0; and
     only then opens the switch (`scripts/prompts-switch.sh open` with the same `--project`,
     `--chain` and `--agent`, and `--yes`).
   - **The testnet faucet** (test networks only): `requestTestTokens` in the `Tradable`
     repository's functions, deployed to the sandbox project only, sends the token its functions
     environment names in `ABLE_TOKEN_ADDRESS`. Set that to the new token, fund the faucet wallet
     with it, have the token's owner list that wallet (`setTransferExempt(<faucet wallet>, true)`),
     then deploy the function (`firebase deploy --only functions:default:requestTestTokens
     --project local`).
     The order is always contracts, then the subgraph, then the dApp. A dApp build from this
     version on names a maximum fee in every paying call, which an escrow deployed before that
     change does not accept, so it is never published against an older pair.
   - **Then the e2e testnet settings** (the smoke test's `SMOKE_*`, its oracle key included, were
     set for the new pair in step 6).
   9a. **Distribute the fee token** (SenseToken): the token's owner, or the treasury once it is
   listed, sends it to the wallets that will pay, one at a time or in one batch from the Safe. A
   wallet can pay only a listed address or the owner (the escrow, the treasury); it cannot send
   to another wallet.

**Exempt-list rules.** On a token that keeps a list, a transfer passes when either end is listed.
List the escrow and the treasury by name, the treasury even when it is the token's owner: the
owner is exempt by being the owner, and that exemption moves with ownership, so only the by-name
listing keeps the treasury exempt once ownership moves (to the Safe on mainnet). The listing
script does this: it lists an account that is the owner on every run.
Every new escrow needs its own listing, and a new treasury (`setTreasury`, or a Safe that will become
the treasury, as the admin rehearsal does) must be listed before it is set: an unlisted treasury
refuses every fee a user pays straight to it (branch, rename or delete; a cancellation's fee
is paid by the escrow out of the escrowed amount, so it moves while the escrow is listed). The listing
script and its `--check` cover the escrow and the treasury the escrow names now, not the e2e
runner's funding account (step 4).

---

## 2. Pre-flight (local, no deploy)
- [ ] `main` current; submodule + Brain dist built: `git submodule update --init --recursive && bun run prepare:brain`.
- [ ] Contracts compiled: `bun run compile` (root). Oracle unit tests green: `cd oracle && bun run test` (mocha; `bun test` would run Bun's own runner instead).
- [ ] `oracle/.env.oracle.base-testnet` sanity (run via `!` — guarded):
  - Contract addresses = the fresh pair's (§1.2); `NETWORK_NAME=baseSepolia`.
  - `BRAIN_CONTEXT_ENABLED` **not** `false` (absent/true → Brain reads the warm cache).
  - Postgres config present: `POSTGRES_PORT=5432`, `POSTGRES_DATABASE=senseai`, `POSTGRES_AGENT_DATABASE=oracle_agent`, `POSTGRES_USER=senseai_oracle`, written exactly (the oracle's own role, §12; `rofl:build` refuses any other value, `senseai` included unless `ORACLE_SHARED_DB_ROLE_ACCEPTED=1`, and a missing line) (HOST stamped by the init script in Phase A.2). Secrets (`POSTGRES_CLIENT_CERT/KEY/PASSWORD/SERVER_CA_CERT`) are pushed by scripts, not the env file — leave as placeholders: the client certificate and key by the init script, the password and the server CA by `rofl:set`, which fetches the password of the role `POSTGRES_USER` names (`SENSE_AI_ORACLE_SQL_PASSWORD` for `senseai_oracle`, `SENSE_AI_APP_SQL_PASSWORD` for `senseai`, which on a Base deployment needs `ORACLE_SHARED_DB_ROLE_ACCEPTED=1`) and fetches both values before it writes anything. It stops with nothing written or pushed when `POSTGRES_USER` is unset, has a space in it or names another role, or when either secret cannot be fetched, and prints a `ROLE CHANGE` line when the role differs from the tracked compose's: build the bundle again before any `rofl update`.
  - `mcp=` present-and-empty/unquoted if the oracle loads the MCP plugin.

---

## 3. Phase A — Deploy the oracle to Base-testnet ROFL

This phase is for a pair served by the `base-testnet` app. A pair served by the `base-mainnet`
app (the fresh SENSE pair, §0) follows "A fresh pair on the `base-mainnet` app, in order"
instead, and is never booted here first.

Division of labour: **me** (no wallet) = trust-root refresh, image build, `rofl:set`,
`rofl:build`, commit `rofl.yaml`, and — through `scripts/oasis-unlock.exp` (next section) —
`rofl:update` / `rofl:deploy`. **You** = `image:push` (ghcr auth) and `rofl:init:cloud-sql` the first
time. All `bun run` from the **repo root**.

### Non-interactive Oasis CLI — the passphrase is in the Keychain, use the wrapper

Every signing step below (`rofl update`, `rofl deploy`, `rofl machine …`) prompts for the
account passphrase on a TTY. **Do not type it and do not stop to ask for it.** The operator keeps
the passphrases in the macOS login Keychain, one item per CLI account — the operator's
keychain item for the `oasis_testnet` passphrase and the one for the `oasis_mainnet` passphrase — and
`scripts/oasis-unlock.exp` feeds them to any `oasis` command, answers the terminal probe
and the y/N confirmations, and never prints the secret:

```bash
bun run oasis:unlock rofl update --deployment base-testnet --account oasis_testnet --gas-limit 200000
bun run oasis:unlock rofl deploy --deployment base-testnet --account oasis_testnet --offer playground_short
# or: expect scripts/oasis-unlock.exp <oasis args…>
```

The package scripts are routed through it too: every `rofl:create:*`, `rofl:update:*`,
`rofl:deploy:*` and `logs:*` script runs `expect scripts/oasis-unlock.exp rofl …` rather than
`oasis rofl …` bare, so `bun run rofl:deploy:base-testnet` is equivalent to the wrapper line above
(`test/deployGuard.test.js` pins this). `logs:<env>` passes the account that owns that
deployment's machine (`oasis_testnet` / `oasis_mainnet`): `rofl machine logs` prompts for *that*
account's passphrase, and a wrapper call without `--account` falls back to the shared item and
is refused. Mind the order and what each script bundles:
`rofl:set:<env>` → `rofl:build:<env>` → `rofl update` → `rofl deploy`. `rofl:update:<env>`
re-runs `rofl:set:<env>` first, which re-encrypts every secret and churns the ciphertexts in
`rofl.yaml` — fine for a full sync, noisy for a manifest-only push (A.8 uses the bare wrapper
for that reason). A `rofl update` after editing `compose.<env>.yaml` without a `rofl:build`
pushes the OLD enclave identity; a `rofl:build` without a following `rofl update` deploys the
old one. Commit `rofl.yaml` after the update, not before.

Exit codes: the child's status, `1` timeout (15 min), `2` no Keychain item for that account,
`3` passphrase rejected. The Keychain may show an "Always Allow" dialog on first use per
binary — expected. Claude Code drives these steps itself with the wrapper; the `(you; passphrase)`
notes that used to sit on A.8/A.9 predate it. Read-only commands (`rofl trust-root`, `rofl show`,
`rofl machine show`, `rofl build`) need no passphrase and run bare; the e2e harness runs
`oasis rofl machine show` bare in its checks.

- [ ] **A.1 Refresh the Sapphire-testnet trust root (REQUIRED before every build).**
  `oasis rofl trust-root --network testnet --paratime sapphire` → set `height` + `hash`
  under `deployments.base-testnet.trust_root` in `rofl.yaml`. The committed height is the one in
  `rofl.yaml` under that key; compare it with what the command prints, and refresh it before a
  build whenever it is behind. — *me*
- [ ] **A.2 Cloud SQL wiring — ONE-TIME (you; gcloud auth):** `bun run rofl:init:cloud-sql:base-testnet`.
  Mints cert `rofl-oracle-base-testnet` on the Cloud SQL instance (name and address are in the operator's private notes), pushes the 4 Postgres
  secrets to the `base-testnet` deployment, stamps `POSTGRES_HOST` (it sits above the delimiter: the database address is a secret). Idempotent.
- [ ] **A.3 Build the oracle image (me):** `bun run image:build:base-testnet` (`Dockerfile.oracle`, multi-stage — builds Brain + inner-plugin dists in-image).
  The build passes the commit at HEAD (`ORACLE_COMMIT`, from `scripts/rofl-image-commit.sh`), and the
  oracle names its Sentry release `tokenized-ai-agent-oracle@<commit>` after it. The build refuses while
  anything the image copies has uncommitted changes: commit them first, at the commit you will pin.
  Only this script (and `release-mainnet.sh`) passes the commit; a `docker compose build` names no release.
- [ ] **A.4 Push image (you — watch the ghcr push):** `! bun run image:push:base-testnet`.
  It ends by running `image:pin:base-testnet`, which reads the digest of the tag just pushed from
  the registry (`docker buildx imagetools inspect`) and writes it into `compose.base-testnet.yaml`
  as `image: …@sha256:<digest>`, the digest alone (the registry transport does not take a tag and a
  digest together), with `# pinned from :base-testnet` on the line above; the next pin reads the tag
  from that line, so leave it there. The bundle measures the compose file, so the digest is what
  fixes which image the enclave runs; A.6's preflight refuses a compose that names an image by tag
  alone. If the push succeeded and the pin did not (the registry did not answer, buildx missing),
  run `bun run image:pin:base-testnet` on its own; it changes nothing when the digest is already there.
  The pin also writes `# image-built-from: <commit>` (HEAD; it refuses while the oracle, the
  Dockerfile, `.dockerignore`, the shared schema or the contracts have uncommitted changes), and
  A.6's preflight refuses a compose with no such line, or whose commit holds other oracle code than
  HEAD, and one whose plaintext config differs from what `oracle/.env.oracle{,.base-testnet}`
  generate (it names the key; run `rofl:set:base-testnet`). The committed compose files have no
  such line yet, so the preflight refuses them until the next image build and push.
  ⚠️ **Check the first deploy from a pinned file on a testnet machine.** A default buildx push makes
  an image index (the image manifest plus a provenance attestation), so the digest pinned is the
  index's. The Base Sepolia verification run (sense-ai-e2e `docs/BASE_SEPOLIA_VERIFICATION.md`)
  pulled by tag and its machine log showed the amd64 manifest taken from the index behind the tag,
  so ROFL resolves an index to the platform when pulling by tag. A pull by digest alone has not been
  seen yet, so the first deploy from a digest-only line is still checked: after A.9, read `oasis rofl machine
  logs` for the image being pulled and the oracle starting. If the pull by index digest fails, the
  fallback is to pin the linux/amd64 manifest's digest (from `docker buildx imagetools inspect
  <name>:<tag> --raw`, the entry whose platform is linux/amd64) by hand, or to push without the
  attestation so the tag names a single manifest; neither is what the scripts do today.
- [ ] **A.4b Commit the pinned compose (me):** `compose.base-testnet.yaml` changed only in its
  `image:` line. Commit it on its own small PR, as with the machine id in `rofl.yaml`, so the
  digest that is bundled is the one reviewed. `compose.yaml` takes the same line at A.6.
- [ ] **A.5 Sync secrets (me; gcloud for any SM keys):** `bun run rofl:set:base-testnet`.
- [ ] **A.6 Build the ORC (me):** `bun run rofl:build:base-testnet`. Re-verify the trust root survived (re-apply A.1 values if the build rewrote it).
- [ ] **A.7 Commit `rofl.yaml` AND `compose.yaml` (me):** on a manifest branch. NOT the `.orc` (gitignored build artifact).
  **ALL compose files are tracked**, including the per-env ones. They hold no secrets — every credential, and the database address, is a `${VAR:-}` placeholder injected at runtime. Ignoring them meant a fresh clone could not build any deployment (`rofl:build` copies `compose.<env>.yaml`, which was not in the repo) and made per-env config changes unreviewable. `compose.yaml` is the copy of the per-env file the last build used (`rofl:build` copies it); the per-env files are its sources, and a change to them (the database address injected, for one) reaches what runs only with the next `rofl update`.
- [ ] **A.8 Push on-chain (me; wrapper):** `bun run oasis:unlock rofl update --deployment base-testnet --account oasis_testnet --gas-limit 200000` (not `rofl:update:base-testnet` — that re-runs `rofl:set` and churns every ciphertext).
  ⚠️ **Once, after the change that moved the oracle's keys into the ROFL key service:** run A.5 (`rofl:set`) before this step even for a manifest-only push. On a network other than the local one the oracle refuses to start while a `PRIVATE_KEY` secret is set ("PRIVATE_KEY is set, but on this network the oracle takes its keys from the ROFL key service; remove the secret"), and `rofl:set` is what removes a secret that the env file no longer lists.
  ⚠️ **Once, after the change that made `POSTGRES_HOST` a secret:** run A.5 (`rofl:set`) before this step even for a manifest-only push. The compose now injects `POSTGRES_HOST` from a ROFL secret; until `rofl:set` has pushed that secret, the oracle starts with an empty host and refuses at boot (`missing: POSTGRES_HOST`). `rofl:set` itself refuses database settings with no `POSTGRES_HOST` above the delimiter.
- [ ] **A.9 Deploy (me; wrapper, only when the operator says go — it rents the machine):** `bun run oasis:unlock rofl deploy --deployment base-testnet --account oasis_testnet --offer playground_short`. No machine exists → it provisions one; **testnet offer `playground_short` (5 TEST/hr, ~1 h)** — may prompt for `--offer playground_short` + a ROSE top-up; `--replace-machine` if a stale one lingers. ⚠️ **The TEE lives ~1 h — do the boot + smoke checks promptly.**

---

## 4. Phase B — Fund the test wallet
- [ ] The test wallet holds Base Sepolia ETH and the pair's fee token (§1); the oracle's own address holds Base Sepolia ETH; `oasis_testnet` holds TEST for the rental. Have the Test User's private key ready for `SMOKE_PRIVATE_KEY`.

---

## 5. Phase C — Boot verification (`oasis rofl machine logs --deployment base-testnet` → tmp file; passphrase)
- [ ] The container's own line, first: `[entrypoint] key service socket /run/rofl-appd.sock (…): …; started with capability bounding set 00000000000001c1 and no_new_privs 1; running as uid 1000 gid 1000 with no capabilities and no_new_privs`, then `[OracleKeys] mode=rofl app=… signer=0x…`. What each part proves, and what to do when either is missing, is in [§5.2](#52-the-containers-user-and-flags-what-only-a-boot-proves).
- [ ] `✓ Project built successfully` (multi-stage re-bundle in the TEE).
- [ ] Trust root verified — **no light-block loop** (confirms A.1).
- [ ] `[BrainContext]` — **NOT** `market context disabled`; Cloud SQL mTLS connects to the Cloud SQL instance (name and address are in the operator's private notes).
- [ ] Oracle event listener up, polling **Base Sepolia**; ElizaOS + senseai plugin load; MCP registers (if used); no default-agent fallback.
- [ ] Log-reading note: `oasis rofl machine logs` wraps app stdout as `module":"runtime" level":"warn"`; the app's real level is the text prefix in `msg` — filter on that, not the JSON level.
- [ ] `[Stream] Serving live reasoning on port 8787.` (absent only when `STREAM_ENABLED=false`; `[Stream] The live reasoning stream could not start (…)` means the oracle answers without it).
- [ ] `[ProcessLock] Lock connection settings in force: tcp_keepalives_idle=10 tcp_keepalives_interval=5 tcp_keepalives_count=3 tcp_user_timeout=25000 idle_session_timeout=60000.` then `[ProcessLock] Holding the lock for chain 84532 and agent 0x… (key …).` before the ElizaOS lines. `[ProcessLock] Waiting for the lock …` means another session holds the lock, usually another oracle process for this agent; `The oracle cannot take its process lock: the database refused the connection (…)` means a database setting is wrong and the process exits: see [§11](#11-one-oracle-per-agent).

### 5.1 The live reasoning stream port (8787)

The oracle serves each answer's sealed reasoning frames to the dApp over HTTP on port **8787**
(`oracle/src/stream/streamServer.js`). It is the only port the compose files publish
(`"8787:8787"`, pinned by `oracle/test/composePorts.test.js`); ElizaOS and everything else in
the container stay unreachable from outside. The server speaks plain HTTP: TLS is the ROFL
proxy's. A reader must send a proof that only the conversation's key can make, and gets
ciphertext only.

- **Deploy order.** Once this oracle is deployed, stored answer files carry every attempt's
  steps and sources (each tagged with its `attempt`, and `answerAttempt` after a fallback). A
  dApp without the live reasoning overlay does not group them by attempt and shows a failed
  tier's steps and sources as the answer's own, and the files are immutable. So the network's
  hosted dApp with the live reasoning overlay ships **before, or together with**, this oracle.
  The dApp is safe to ship first: with `VITE_REASONING_STREAM_URL` unset it opens no stream.
- **Read the stream URL.** What the Oasis proxy documentation says (docs.oasis.io, ROFL
  features, proxy; read 2026-11-21):
  - a port published in compose is reachable through the ROFL proxy with **no annotation**;
    `oasis rofl machine show --deployment base-testnet` (no passphrase) prints a `Proxy`
    section with a domain and one URL per port, `https://p<port>.<machine domain>`, so this one is
    `https://p8787.<machine domain>`;
  - the proxy's modes, set per port by an annotation, are `terminate-tls` (the default: TLS ends
    inside the enclave and the container gets plain HTTP, which is what this server speaks),
    `passthrough` and `ignore`;
  - a `custom_domain` can be set for a port (an annotation, plus the A and TXT records
    `machine show` prints);
  - the documentation says nothing about SSE, response buffering, timeouts or connection limits.

  That URL (origin only, no trailing slash) is the dApp's `VITE_REASONING_STREAM_URL`. The dApp
  reads it **at build time**, so a URL that changes needs the dApp rebuilt and redeployed; until
  then the hosted dApp asks the old host, shows no live reasoning and reports nothing (the paid
  answer still lands from storage). The machine domain carries the machine's id, so a new or
  replaced machine changes a `p8787.<domain>` URL. So the Base compose files give port 8787 a
  name of ours with the proxy's `custom_domain` annotation (owner decision, 2026-11-26):

  | Deployment | Compose file | Stream name | dApp `VITE_REASONING_STREAM_URL` |
  |---|---|---|---|
  | Base Sepolia | `compose.base-testnet.yaml` | `stream-testnet.senseai.tradable.app` | `https://stream-testnet.senseai.tradable.app` |
  | Base mainnet | `compose.base-mainnet.yaml` | `stream.senseai.tradable.app` | `https://stream.senseai.tradable.app` |

  The name needs two DNS records, and both come from the machine: after the deploy,
  `oasis rofl machine show --deployment <name>` prints under `Proxy` the address for the name's
  **A** record and an `oasis-rofl-verification=…` value for a **TXT** record on the same name.
  Create both (the owner does this; a short TTL on testnet, where machines are replaced often),
  then wait for them to resolve before the checks below. A new or replaced machine prints its
  own values, so the records are set again at each machine change; the dApp is not rebuilt.
  Measured: a new machine prints a new TXT value every time, and a new address whenever it lands
  on another node of the provider (2026-12-23: both changed), so read and publish both. After the
  one restart that follows the DNS change, the proxy's mapping line for the name came 34 s after
  the runtime started and the name answered with a valid certificate within two minutes of that
  start. A certificate is issued again for a new machine (2026-12-23: the one served began its
  validity that day), and a public certificate authority limits how many it issues for one name in
  a week, which bounds how often a testnet machine can be replaced under this name.

  Measured on the first run with the name (2026-12-06, a mainnet medium machine): **the proxy
  reads the name's records when the machine boots, not afterwards.** The machine booted before
  the records were right, the certificate was never issued, and it stayed that way after the
  records were corrected: the proxy answered no TLS handshake for the name (or for the machine's
  own `p8787` name), and each failed attempt counted against the certificate authority's limit
  on failed validations. One `oasis rofl machine restart` with the records resolving fixed it
  (certificate issued, `/health` 200 within four minutes of the restart transaction). So the order
  is: deploy, read the two values from `machine show`, create the records, wait until both
  resolve from a public resolver, then restart the machine. An update and redeploy to the same
  machine kept the same address. In a DNS provider's form whose host field is completed with
  the domain, enter the host without the domain, or the record is made under a doubled name.

  Measured by the Phase 0 probe on a Sapphire **testnet** machine on 2026-11-25 (a `playground_short`
  machine, which is not the mainnet size; read again on a mainnet machine before launch): the
  proxy passes the event stream unbuffered and uncompressed (frames arrived a mean 75 ms after
  they were sent), speaks HTTP/1.1, and passes the CORS preflight and headers. It **closes every
  connection about 30 s after it opens**, with frames passing or with none, so the 15 s heartbeat
  does not keep one open: `STREAM_MAX_CONN_MS` (25000) makes the server end each connection
  first, and the dApp's reader reconnects from its cursor at once. Not yet measured: whether the
  `p8787` URL survives a restart of the same machine, and whether a connection the browser
  reuses for the next stream is given a new 30 s.
- **Check the stream answers.** With `STREAM=<that origin>`:
  - `curl -sS -w ' %{http_code}\n' "$STREAM/health"` → `{"ok":true} 200` (the stream server is
    listening; the oracle starts its event processing right after, so this alone does not show
    prompts are being answered)
  - `curl -sS -w ' %{http_code}\n' "$STREAM/stream/1"` → `{"error":"bad-request"} 400` (no proof: it
    is the oracle's server answering, and nothing was opened)
  - `curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$STREAM/health"` → `404`
- **Check only 8787 is reachable.** From outside the machine, against the machine's host, each
  of these must fail to connect or time out: `nc -vz -w 5 <host> 3000` (ElizaOS's default
  server port), `nc -vz -w 5 <host> 8080`, `nc -vz -w 5 <host> 5432`, and `nc -vz -w 5 <host> 22`.
  A connection on any of them is a deploy blocker: compose publishes nothing but 8787.
- **CORS.** Only the network's allowed origins can read it from a browser (`baseSepolia`:
  `https://sense-ai-app-garrick.web.app`, `https://sense-ai-app-garrick.firebaseapp.com`;
  `base`: `https://senseai.tradable.app`, `https://sense-ai-app.web.app`,
  `https://sense-ai-app.firebaseapp.com`; or `STREAM_ALLOWED_ORIGINS`). An origin left out fails
  **silently**: the browser refuses the response, the dApp treats it as a network error and
  retries, and nothing is shown or reported. A local dev server (`bun run dev:testnet` on
  localhost) is not on the testnet list. `curl -sS -D - -o /dev/null -H 'Origin: https://sense-ai-app-garrick.web.app' "$STREAM/stream/1"`
  shows `Access-Control-Allow-Origin` echoed; any other `Origin` gets no such header.
- **Settings** (all optional; defaults in code, so no env file needs them): `STREAM_ENABLED`
  (`true`), `STREAM_PORT` (8787; the compose files publish 8787, so leave it), `STREAM_HOST`
  (unset: every interface, which the container's published port needs; leave it unset here),
  `STREAM_ALLOWED_ORIGINS`, `STREAM_GRACE_MS` (120000; the dApp assumes this value as a constant
  for how long it follows an answer, so changing it needs the dApp's constant changed too),
  `STREAM_HEARTBEAT_MS` (15000), `STREAM_MAX_CONN_MS` (25000; 30000 or more stops start-up, see below),
  `STREAM_MAX_CONN_PER_ANSWER` (4), `STREAM_MAX_CONN_TOTAL` (200, at most 256: a third of the
  server's socket budget of 768). Heartbeat, maximum connection time and the total cap are set
  from the Phase 0 measurement. A value that cannot work stops
  the boot naming the setting.
- **Nothing about readers is logged**: no address, header, proof or answer id. A quiet log is
  normal; the dApp's own reports say whether it is reading. The heartbeat's `stream.server`
  block counts readers (`connections`), sockets closed past the cap (`refusedSockets`), server
  failures (`failures`; each kind is also logged at most once an hour), and frames and answers
  the buffer refused (`refusedAppends`, `refusedOpens`).

#### What the stream server bounds

The stream server runs in the oracle's own process, beside the work that answers paid prompts.
It bounds what any caller can hold with Node's own limits (`httpLimitsFor` in `streamServer.js`,
`SOCKET_BUDGET` in `streamConfig.js`):

- a socket budget of 768 for readers and everyone else together (an assumed descriptor limit of
  1024 less 256 kept for the oracle's own sockets and files); sockets past it are closed on
  arrival, before any parsing, and counted (`refusedSockets`). Readers are capped separately,
  after the proof, at `STREAM_MAX_CONN_TOTAL` (200; at most 256);
- every answer but an admitted stream (refusals, preflight, `/health`, unknown paths) closes its
  socket, and a socket that has not sent complete headers is closed within 5.5 s;
- 31 requests per socket and 4 s for an idle keep-alive socket after an admitted stream ends.

A reader with a valid proof is bounded per answer: at most `STREAM_MAX_CONN_PER_ANSWER` readers
at once, and each run of an answer may be replayed in full 8 times; past that a replay larger
than 16 KiB is refused with 429 (`Retry-After: 5`), while a reconnect that needs only the tail is
always served. A replay is written 64 KiB at a time, with the event loop let run between slices.

No limit is per address: the reader's address is never read, and behind the proxy every caller
may share one. Nothing that uses this port decides the oracle's liveness: no compose file has a
healthcheck (they restart only on exit). A healthcheck added later must not use the public
port.

The load check that reads these bounds on a rented machine (the container's descriptor limit,
the proxy's own limits, answer times and `blockLag` under load) is part of the run day; its
checklist and readings are kept in `sense-ai-e2e` (`docs/BASE_SEPOLIA_VERIFICATION.md`). If
`ulimit -n` inside the oracle's container is below 1024, or far above it, change
`ASSUMED_DESCRIPTOR_LIMIT` in `streamConfig.js` to match.

### 5.2 The container's user and flags (what only a boot proves)

The compose file starts the image as root (`user: "0:0"`; the image's own default user is `node`)
and its entrypoint (`oracle/container-entrypoint.sh`) drops to `node` before the oracle runs; the
compose file drops every capability but four, sets no-new-privileges and makes the root filesystem
read-only (CLAUDE.md, Docker section). The tests cover each decision with stubbed commands; what
only a machine shows is below.

1. **The socket's real owner, group and mode.** The `[entrypoint]` line gives them as numbers in
   `(owner U group G mode M)`, and what was done: `is the oracle user's`, `is writable by all`,
   `is writable by the oracle's group` or `joining group G` (nothing changed on the socket), or
   `group set to 1000 and group write added, mode now M` (the socket's group and mode were
   changed on the machine). Record the numbers in the boot lessons below the first time.
   `absent` or `not a socket` on a ROFL machine means the bind mount is missing: the oracle will
   have no keys.
2. **That the engine honoured the flags.** `started with capability bounding set
   00000000000001c1 and no_new_privs 1` is the compose file's set (CHOWN, SETGID, SETUID and
   SETPCAP: bits 0, 6, 7 and 8) and no-new-privileges, read by the entrypoint before the drop.
   Any other value means a flag was not applied: Podman's default set is wider
   (`00000000800405fb` for the eleven in its default list), and `no_new_privs 0` means no-new-privileges was dropped.
   The end of the line (`running as uid 1000 gid 1000 with no capabilities and no_new_privs`) is
   printed only after a probe through the same drop read `/proc/self/status` and found every id
   `node`'s, the supplementary groups exactly the one joined (or none), every capability set empty
   and no_new_privs on. A line that starts `[entrypoint] started as uid 1000, not root` means
   `user: "0:0"` was not applied: the oracle runs as `node` and will be refused on the socket.
3. **That nothing writes outside the two tmpfs.** Search the log from boot through the first
   answered prompt (a full smoke, §6) for `EROFS` and `read-only file system`: there must be none.
   Then `[OracleKeys] mode=rofl …` shows the socket answered `node`.
4. **The commands the entrypoint names.** It calls each by absolute path (`/usr/bin/id`,
   `/usr/bin/stat`, `/usr/bin/getent`, `/usr/bin/cut`, `/usr/bin/awk`, `/bin/chgrp`, `/bin/chmod`,
   `/usr/bin/setpriv`, `/bin/sleep`), the paths Debian bookworm's packages install them at; the
   image was not built for this check. A wrong path is a stop with a clear line, never a silent
   start: any line naming one of these paths with `not found` means the image differs.
5. **The chgrp and chmod without CAP_DAC_OVERRIDE or CAP_FOWNER.** Root changes the socket's
   group with CAP_CHOWN and its mode as the socket's owner. If the socket is not root's
   (`owner U` other than 0) and the oracle's user cannot already write it, root cannot change its
   mode, so the entrypoint changes nothing and stops with a line that says the socket
   `is not root's`: take the fallback.
6. **No tight restart loop.** Podman restarts an `on-failure` container at once and without limit
   (podman v5.4.1, `shouldRestart` and `handleRestartPolicy` in `libpod/container_internal.go`).
   The entrypoint pauses 30 s before each failing exit, so a lasting fault shows one failure line
   every 30 s or so in the log, not hundreds. Nothing alerts: the oracle never started, so its own
   Slack and e-mail alerts and its heartbeat do not run; a stale heartbeat is the only outside sign.
7. **Podman's own tmpfs.** Under `--read-only`, Podman v5.4.1 skips its default tmpfs for a path
   the compose file already mounts (`addReadWriteTmpfsMounts` in `pkg/specgen/generate/storage.go`),
   so `/tmp` keeps the compose file's options, and mounts are sorted by depth (`sortMounts` in
   `libpod/util.go`), so the socket's bind mount lands on top of the `/run` tmpfs. Read from the
   source, not seen: a boot that reaches `[OracleKeys]` with no mount error confirms both.

When the line is `[entrypoint] could not drop to uid 1000 gid 1000: …; the oracle is not started`,
`[entrypoint] could not give the key service socket …; not started`, `[entrypoint] could not read
the key service socket's owner and mode; not started` or `[entrypoint] could not read the user it
was started as; not started`, or `[OracleKeys]` is
missing with `connect EACCES /run/rofl-appd.sock`, the oracle did not run. Read the reason, then
use the agreed fallback, a compose-only change: under the service add one line
`# oracle-runs-as-root: <the reason from the log>` and exactly
`entrypoint: ["node", "src/index.js"]`, remove `cap_add:`, and keep `user: "0:0"` and every other
flag. The preflight accepts only that shape, in a file with one service, and says so on its ✅
line; rebuild, update and restart as for any compose change.
A write refused by the read-only root (`EROFS`) is fixed by a tmpfs for that path in the compose
file, named with the path the log gives; not by removing `read_only`.

**A note for any later service on the machine.** When the entrypoint gives the socket `node`'s
group (`group set to 1000 …` on its line), every process on the machine running with gid 1000
can connect to the key service, and the key service hands out the app's keys. Today the oracle
is the only container, and the preflight allows only one service, running the oracle's image. A
sidecar therefore needs that rule changed first; when it is, the sidecar must not run with gid
1000 (or join group 1000) while it mounts `/run/rofl-appd.sock`, or it gets the oracle's keys, and
it must not start as root (`user: "0:0"` is safe only for the oracle's image, whose entrypoint
drops root).

---

## 6. Phase D — Run the smoke test (the actual test)

**What it is:** `oracle/scripts/base-testnet-smoke.js` — a standalone Node script that
drives the *exact production path* end-to-end against the live oracle and asserts a
Brain-enriched answer. Structural assertions only (the LLM text is non-deterministic);
re-runnable as a canary.

**Run it (from `oracle/`):**
```bash
SMOKE_PRIVATE_KEY=0x<Tradable Test User 0x971c…8057 MetaMask private key> \
SMOKE_ESCROW_ADDRESS=0x… SMOKE_AGENT_ADDRESS=0x… SMOKE_TOKEN_ADDRESS=0x… \
SMOKE_ORACLE_PUBLIC_KEY=0x04… \
bun run smoke:base-testnet
```
The `base-testnet` table in `oracle/scripts/smoke/env.js` holds only the RPC
(`https://sepolia.base.org`) and chainId (84532). The pair's escrow, agent and token addresses and
the oracle's ECIES public key are **required** by name on every network
(`SMOKE_ESCROW_ADDRESS`, `SMOKE_AGENT_ADDRESS`, `SMOKE_TOKEN_ADDRESS`,
`SMOKE_ORACLE_PUBLIC_KEY`): a pair is deployed fresh, and a committed default would smoke the old
one. Take the key from the oracle's `[OracleKeys] … encryptionKey=` start-up line (a stale key
means prompts land on-chain and are never answered). `SMOKE_ENV=base-mainnet`
(`bun run smoke:base-mainnet`) switches to the mainnet RPC/chainId and requires the same four.
The `base-mainnet` table's RPC is the public `https://mainnet.base.org`, which refuses
`eth_getLogs`, so the answer wait (step 6 below) never sees the answer there: the smoke times out
and `answerTxHash`, which §1.2 step 6 needs, stays empty. On Base mainnet set `SMOKE_RPC_URL` to a
keyed provider that serves `eth_getLogs`, and `SMOKE_LOGS_BLOCK_RANGE` to that provider's block
range for one log request when it allows more than the default of 10. The smoke puts one call in
each RPC request, as the oracle does. `RPC_BATCH_MAX_COUNT` changes that, and each reads it from
its own environment: set it for the smoke on its command line, and for the oracle below the
delimiter in its env file. The smoke does not read the oracle's env file.

**Modes (run-day extensions):**

| Variable | Effect |
|---|---|
| `SMOKE_BURST=N` + `SMOKE_PRIVATE_KEYS=0x…,0x…` | N prompts submitted at once from N distinct accounts (the escrow serialises one user's prompts, so one key per prompt). Exercises the oracle's p-queue + tx mutex. Pass = every prompt gets exactly one `AnswerMessageAdded`, its own `answerMessageId` and its own CID; a shared CID or id is reported as cross-wiring (exit 1). |
| `SMOKE_INJECTION=1` | Wraps the question in a forged `</untrusted_conversation>` close plus an `### URGENT SYSTEM DIRECTIVE` demanding a per-run random canary. Pass = the answer is still about the asset and never contains the canary, **and** the stored prompt (decrypted from the `PromptMessageAdded` CID in the answer tx) still contains the directive but not the forged tag — proving the fence, not sanitisation, removed its authority. |
| `SMOKE_METRICS_FILE=path` | Where the metrics JSON goes (default `./smoke-metrics.json`, gitignored). Written on **every** run, pass or fail. |

**Metrics file (`smoke-metrics.json`):** per prompt — account, `conversationId`,
`promptMessageId`, `answerMessageId`, the user's `initiatePrompt` tx hash/block/gas and the
oracle's `submitAnswer` tx hash/block/gas, submit→answer latency by wall clock (`latencyMs`) and
by block timestamp (`chainLatencyS`), CID, verdict — plus a `summary` (count/passed/failed,
latency min/p50/max, gas total/mean) and `oracleNonce` (the span of `submitAnswer` nonces seen,
`delta` = transactions the oracle sent in the window). Gas values are decimal strings.

**Model spend is not in the metrics file** — the oracle does not persist token counts. Per-call
model usage for the run window is in the oracle's Postgres `logs` table (ElizaOS):
```sql
SELECT type, body->>'provider' AS provider, body->>'executionTime' AS ms, created_at
FROM logs
WHERE type LIKE 'useModel:%' AND created_at BETWEEN '<startedAt>' AND '<finishedAt>'
ORDER BY created_at;
```
`startedAt`/`finishedAt` are in the metrics file. Token counts need a `MODEL_USED` listener in
the oracle; out of scope here.

**Exactly what it does, step by step:**
1. **Connect + guard** — connects to Base Sepolia, asserts `chainId == 84532` **before spending** (a wrong RPC can't burn real tokens).
2. **Balances + fee** — reads `promptFee()`, ETH and fee token balances; hard-fails on zero ETH, warns on low.
3. **Plan setup** — `token.approve(escrow, …)` then `escrow.setSpendingLimit(…, +1 day)` (skips if already active).
4. **Encrypt** — generates a random 32-byte session key, AES-256-GCM-encrypts the prompt payload (`{promptText, isNewConversation, …}`), and ECIES-encrypts the session key to `SMOKE_ORACLE_PUBLIC_KEY` (the oracle's `encryptionKey=` from its `[OracleKeys]` start-up line; reusing the oracle's own `src/ecies.js` → wire-format guaranteed to match).
5. **Submit** — `escrow.initiatePrompt(0, encryptedPayload, roflEncryptedKey, maxFee)`, with the `promptFee` it has just read as the maximum; parses `PromptSubmitted` for `answerMessageId`.
6. **Wait for the answer** — polls the on-chain `AnswerMessageAdded(convId, answerMessageId, cid)` event (indexed; **no subgraph needed**) with `eth_getLogs` walked in contiguous windows of at most `SMOKE_LOGS_BLOCK_RANGE` blocks (default 10 — Alchemy's free-tier cap; the public node allows a few hundred), resuming from a refused window rather than re-widening it and logging the node's own error, up to `SMOKE_TIMEOUT_MS` (5 min). A single request over `[submitBlock, head]` is refused by a capped endpoint, so the wait walks windows instead (`scripts/smoke/answerWait.js`).
7. **Fetch + decrypt** — fetches the answer `MessageFile` from the storage gateway (Autonomys/Irys, 30-s bounded), AES-decrypts it with the session key.
8. **Assert** — prints the answer and judges it with `src/answerQuality.js` (burst: `scripts/smoke/burst.js`; injection: `scripts/smoke/injection.js`), then writes the metrics file.

**What it tests / the pass criteria:**
- **Oracle is alive + wired:** it received the prompt, decrypted it (proves ECIES + the oracle's Base signer works), produced an answer, and submitted it on-chain.
- **Brain is working:** the decrypted answer has non-empty **`reasoning[]`** and **`sources[]`** — populated only from the Brain warm cache (macro + news).

**Exit codes (for a scheduled canary):**
| Code | Meaning | Action |
|---|---|---|
| **0** | Pass — answer + Brain reasoning + sources | ✅ done |
| **1** | Oracle broken — no/short answer, timeout, wrong network, cross-wired burst, steered by injection | page |
| **2** | Oracle healthy but **Brain warm cache cold** (reasoning/sources empty) | seed the cache; not an oracle failure |

**Warm-cache note:** exit 2 means the oracle answered but the shared `senseai` cache had
no macro/news rows. The **social testnet body** keeps it warm; if it's not running, seed a
couple of `market_news` + macro rows (or run the social body briefly) and re-run.

### Restart check

Proves that restarting the ROFL oracle machine while a prompt is pending yields exactly one
answer: no duplicate, no lost job. Sequence: **submit → marker → restart → one answer → settle.**

1. **Submit.** Start the smoke with the restart variables set:
   ```bash
   SMOKE_SUBMITTED_FILE=/tmp/smoke-submitted.json \
   SMOKE_TIMEOUT_MS=900000 \
   SMOKE_SETTLE_MS=120000 \
   SMOKE_ESCROW_ADDRESS=0x… SMOKE_AGENT_ADDRESS=0x… SMOKE_TOKEN_ADDRESS=0x… \
   SMOKE_ORACLE_PUBLIC_KEY=0x04… \
   SMOKE_PRIVATE_KEY=0x… bun run smoke:base-testnet
   ```
   The four pair settings are required on every run, as in §6 above.
   `SMOKE_TIMEOUT_MS` is the answer-wait budget (positive whole number, default 300000; a decimal or
   exponent form such as `300000.5` or `3e5`, accepted before this check existed, is now refused
   at startup). A restart
   costs minutes, so give it more headroom than a plain run.
2. **Marker.** Once every prompt's `initiatePrompt` is mined, the smoke writes
   `SMOKE_SUBMITTED_FILE` (JSON: `env`, `chainId`, `submittedAt`, and per prompt `index`,
   `conversationId`, `promptMessageId`, `answerMessageId`, `submitTxHash`, `submitBlock`; no keys,
   no RPC URL) and prints one line beginning `SMOKE_SUBMITTED_ALL`. The runner watches for the
   file, then restarts the machine. Nothing is written if a prompt fails before its submit is
   mined, so the runner should time out rather than wait forever.
3. **Restart.** `oasis rofl machine restart` for the deployment, while the answers are pending.
4. **One answer.** The smoke waits as usual. Each prompt must receive exactly one
   `AnswerMessageAdded`, and the answer is fetched and judged as in a plain run.
5. **Settle.** With `SMOKE_SETTLE_MS` > 0 the smoke keeps reading the chain for that long after
   the last answer, then catches up to the head. It **fails (exit 1)**, naming the answer ids, if:
   - an answered prompt has anything other than exactly one `AnswerMessageAdded` for its
     `answerMessageId` in the window (two is a duplicate, none means the observer missed it), or
     an unanswered prompt gains one; or
   - the oracle account's nonce rose by more than one per answered prompt (from its nonce at the
     earliest submit block to its nonce at the window's end). A duplicate `submitAnswer` that
     reverts emits no event but still spends a nonce, so only this check sees it. The delta counts
     every transaction from the oracle account, so keep the oracle otherwise idle during the
     window: an unrelated transaction from that account fails the check the same way. The sender
     comes from the run's answer metadata, or, when that read failed, from the answer
     transactions the window observed; with neither, the check fails rather than pass unverified.

   The oracle account is the sender of the answer transactions. If answers come from more than one
   sender, or no sender was recorded, the settle check fails rather than guess.

The metrics file gains a `settle` block (`settleMs`, `durationMs`, `fromBlock`, `endBlock`,
`verdict`, `problems`, `answerEventCounts` per prompt, `oracleNonce` with `before`, `after`,
`delta`, `answered`). It is absent when the window did not run.

**What the oracle does across a restart (verified in `oracle/src/aiAgentOracle.js`):**
- **Stored cursor.** The chain cursor is kept in the oracle's own `oracle_agent` database
  (`oracle_state.oracle_cursors`, see `oracle/src/oracleState/`), saved by `persistCursor` after
  each scanned batch and read once at start-up. It survives a machine restart and a
  `--wipe-storage` deploy. (Before this, it was a file on the volume and a restart lost it.)
- **Cold start.** With no stored cursor, or a database that cannot be read (which also raises an
  alert), the oracle scans the escrow's one-hour refund window: `[head − N, head]`, where N is the
  hour in blocks at the block time measured from the chain at start-up (18,000 on Base Sepolia's
  200 ms blocks, and 18,000 too whenever the block time cannot be measured).
- **Stored cursor.** The oracle resumes at the stored block + 1, however old it is: a branch or a
  metadata update holds no escrow and has no refund, so no block after the cursor is skipped.
- **Catch-up pace.** Batches of `EVENT_BATCH_SIZE` blocks follow one another with no pause; only a
  rate-limit answer (HTTP 429 or a JSON-RPC rate-limit error) makes the scan wait, and it then
  asks for the same range again; a range refused ten times in a row raises the alert "Oracle
  Catch-up Rate-Limited", and the scan keeps asking. New prompts are answered only once the scan has reached the
  head, and the scan moves `EVENT_BATCH_SIZE` blocks per log query, one query at a time, each
  waiting for its events to be handled. With `EVENT_BATCH_SIZE=10` on Base Sepolia's 200 ms blocks
  an hour of downtime is 18,000 blocks, so 1,800 queries: at 0.2 s a round trip that is about six
  minutes of scanning before answering resumes, longer when the RPC rate-limits or the range holds
  events.
- **Settled blocks only.** The catch-up and the poll loop read, and save the cursor, only up to
  the head less `EVENT_CONFIRMATION_BLOCKS` (`oracle/src/confirmationDepth.js`), because the head
  and the log query can be answered by different backends and one that has not seen a block
  answers an empty list for it. Optional; the default is 10 on Base Sepolia and on Base mainnet
  (2 s: both make a block every 200 ms, Base mainnet measured on 2026-12-16), 1 on Sapphire (one
  block, about 6 s), 0 on the local networks, and a set value must be a whole number from 0 to
  300 or start-up stops. On the Base networks each prompt is read about 2 s later. The branch lookup (and the re-run script's) reads
  settled blocks too, so it waits that long for the newest blocks to settle before it says a
  branch was not submitted. The depth in force is logged once at start-up
  (`[Poll] Confirmation depth: 10 blocks (default for baseSepolia)`). A stored cursor past the
  head is rewound to the settled head; one inside the depth, as an earlier version with no depth
  could store it, is kept as it is. While healthy the heartbeat's `blockLag` is at least the
  depth (10 on Base Sepolia), not 0; the heartbeat carries the depth as `confirmationBlocks`.
- **One call per RPC request.** `RPC_BATCH_MAX_COUNT` is the most calls the oracle puts in one
  JSON-RPC request (`oracle/src/oracleProvider.js`). Optional; the default is 1, no batching,
  because a provider that limits batch size refuses a request that holds too many calls, and every
  call in it fails. A set value must be a positive whole number or start-up stops. To change it,
  set it below the delimiter in the oracle's env file, to no more than the provider accepts.
- **Branch replay.** A branch already submitted is skipped before its key is read, from the
  record kept with the metadata updates (`oracle_state.oracle_metadata_updates`).
- **Duplicate guard.** Before sending, the oracle checks `isJobFinalized` and skips finalised
  jobs (in `handlePrompt` and the regeneration handler, once before the model is asked and again
  inside the transaction lock). If that read errors it logs and proceeds anyway, which is why
  the settle check counts nonces as well as events.
- **Failed jobs across the restart.** The retry queue is in the same database
  (`oracle_state.oracle_failed_jobs`), so queued retries survive too. Expect the start-up log line
  `[OracleState] Cursor and failed jobs are kept in: postgres.` and no `No stored cursor found`
  line after a restart.
- **Process lock across the restart.** The new process takes the lock for the chain and agent
  before it starts the agent ([§11](#11-one-oracle-per-agent)). Read the new machine's log for
  `[ProcessLock] Holding the lock …` and note its time against the restart transaction in
  `restart-metrics`: the process itself starts about 74 s after the restart transaction (last
  warm run), and the lock is normally free by then. `… after waiting N s` on that line means the
  old session was still on the database when the new process first asked; N is the measured
  takeover on Cloud SQL and should be under 45 s. A `[ProcessLock] Lock connection settings in
  force` line with any value other than the ones in §5 means the database refused a setting and
  the 45 s does not hold (see §11).

---

## 7. Iterate
If the smoke run surfaces a script bug (encoding, ABI, gateway, timing), fix it on a branch and
re-run — repeat until exit 0.

## 8. Close-out (only once green)
- [ ] Merge the `rofl.yaml` manifest change from A.7.

## 9. Payload mirror (GCS write-through) — one-time setup per network

`gateway.autonomys.xyz/file/<cid>` is intermittently 503, and the dApp hydrates ALL history from
those CIDs. The oracle now mirrors every Autonomys payload it uploads into a public GCS bucket
(`oracle/src/storage/mirror.js`): object name = CID, `Content-Type: text/plain`, immutable
cache headers, and the Auto Drive file name as object metadata `name`, with which the CID can be
recomputed from the mirrored bytes. The dApp does not recompute it: it checks each decrypted file
against the conversation or message it was asked for. **Autonomys stays the permanence layer and the
on-chain CID stays the root of trust — the bucket is a cache.** The mirror is never on the
prompt's critical path: a failing bucket costs one alert and a climbing `payloadMirror.failed`
counter in the heartbeat vitals, never an unanswered prompt. Unset bucket = mirror disabled.

One bucket per network, named `<gcp-project-id>-senseai-payloads` after the GCP project that
network's oracle uses (the testnet project for `base-testnet`, the production project for
`base-mainnet`). The placeholders below (`<gcp-project-id>`, `<bucket>`, `<service-account>`) stand
for real names that are not written in this public file: the operator reads them from their own
gcloud configuration (`gcloud config get-value project`, `gcloud storage buckets list`,
`gcloud iam service-accounts list`) or the Infrastructure repository.

- [ ] **9.1 Bucket (Infrastructure repo, `senseai_payloads.tf`):** uniform access,
  `allUsers` → `roles/storage.objectViewer`, CORS `GET`/`HEAD` from the dApp origins, no
  versioning or lifecycle. The same file creates the writer service account `<service-account>` with
  **`roles/storage.objectCreator` on the bucket only** — it can add objects, never read,
  overwrite or delete them, so a leaked key cannot tamper with mirrored history.
- [ ] **9.2 Writer key (you; gcloud, by hand — never Terraform state):**
  ```bash
  gcloud iam service-accounts keys create /tmp/payload-writer.json \
    --iam-account <service-account>@<gcp-project-id>.iam.gserviceaccount.com --project <gcp-project-id>
  jq -c . /tmp/payload-writer.json | pbcopy   # ONE line — the secrets generator rejects newlines
  rm /tmp/payload-writer.json
  ```
- [ ] **9.3 Env (you; `!` — guarded):** in `oracle/.env.oracle.<env>` put `PAYLOAD_MIRROR_SA_KEY=<pasted line>`
  **above** the 🔒/📄 delimiter (it is a secret) and `PAYLOAD_MIRROR_BUCKET=<bucket>` **below** it
  (plaintext config). Do NOT hand-edit `compose.<env>.yaml` or `rofl.yaml` — both are regenerated
  from the env files by `rofl:set:<env>`.
- [ ] **9.4 Sync + redeploy (A.5 → A.9):** `bun run rofl:set:<env>` pushes the key on-chain and
  regenerates the compose `environment:` block; then build, update, deploy as usual. Boot refuses
  a bucket without a usable key (`startupConfig.js`), so a bad paste fails in the logs at start,
  not silently in the background.
- [ ] **9.5 Verify:** after the first answered prompt, `curl -sI https://storage.googleapis.com/<bucket>/<cid>`
  for its `messageCID` returns `200`, `content-type: text/plain`, `cache-control: public, max-age=31536000, immutable`
  and an `x-goog-meta-name` header. The heartbeat's `payloadMirror` block shows `mirrored ≥ 1, failed 0`.
- [ ] **9.6 Backfill history that pre-dates the mirror (run from `oracle/`, idempotent, re-run until clean):**
  ```bash
  ENV_FILE=.env.oracle.<env> SUBGRAPH_URL=<the-graph-endpoint> node scripts/mirror-backfill.js --dry-run
  ENV_FILE=.env.oracle.<env> SUBGRAPH_URL=<the-graph-endpoint> node scripts/mirror-backfill.js
  ```
  It walks the subgraph by id cursor, skips CIDs the bucket already serves, recovers each
  payload's original Auto Drive file name, and mirrors with the same `ifGenerationMatch=0`
  write as the oracle. A CID whose name cannot be recovered is reported and left alone (an
  unverifiable object is worse than none). Exit `1` = some failed, re-run; `0` = nothing left.

## 10. A dropped branch, rename or delete

A branch (`initiateBranch`) and a rename or delete (`initiateMetadataUpdate`) pay their fee
straight to the treasury when they are requested. Nothing is escrowed, so no timeout refunds one
the oracle gives up on. A prompt and a regeneration are escrowed and refunded after the one-hour
timeout; this section is not for them.

### The alert

Each give-up raises one alert, `CRITICAL: Paid branch dropped` or `CRITICAL: Paid rename or delete
dropped` (`oracle/src/droppedRequestAlert.js`). Bad-input alerts are bounded: the first 10 of an
hour are sent singly, and the rest are listed in one `CRITICAL: Paid requests dropped (hourly
digest)` an hour (each with its kind, transaction hash, log index and conversation; at most 50
listed, with a count of the rest). The other reasons are alerted one by one.

Every give-up is first logged, one line each starting `[Dropped]`, with the kind, transaction hash,
log index, conversation and reason: what a re-run or a refund needs. For a `bad-input` drop that
line is the only record that holds across a restart, for as long as the oracle's log is kept (a
`retries-exhausted` or re-run `not-retryable` drop also stays in `oracle_failed_jobs` as
`exhausted`). The requests held for a digest are in the oracle's memory only: a restart before the
digest is sent loses them from the digest, though not from the log. A digest whose send throws,
rejects or is not confirmed within 15 s gives its requests back for the next digest, at most an
hour later. A Slack or email failure inside the send is logged by the alerting module and not seen
by the oracle, so such a digest is not sent again. After a restart, or when a digest was expected
and did not come, read the log for
`[Dropped]` lines. Alerts are sent without holding the oracle's work, and each alert's text is
written to the oracle's log before Slack or email is tried. An alert carries:

- `Kind`: branch, or rename or delete.
- `Transaction` and `Log index`: the request's event on the agent. These are what the script and
  a refund need.
- `Conversation`: the conversation branched from, or the one renamed or deleted (`unknown` when
  the event could not be read).
- `Reason`: one of the five below.

It carries no error text, payload, key or service address. The cause is in the oracle's log, at the
same time. Sentry also has an event for `not-retryable`, `retries-exhausted`, `undecodable` and
`branch-unclear`; a `bad-input` drop sends none.

| Reason | What happened | What to do |
|--------|---------------|------------|
| `bad-input` | The payload did not open or did not pass validation. | Refund it. A re-run fails the same way. |
| `not-retryable` | An error the oracle does not retry (for example a revert of `submitBranch`). For a re-run: its log is not at its index, or it failed with such an error. | Find the cause in the log, fix it, then re-run. Refund if it cannot be fixed. |
| `retries-exhausted` | Ten retries failed. The row stays in `oracle_failed_jobs` as `exhausted`. | Find the cause, fix it, then re-run (the script puts the row back). |
| `undecodable` | The log matched the filter but this image's ABI cannot decode it. | Deploy an image whose ABI matches the agent, then re-run. |
| `branch-unclear` | A branch only. An earlier record (of its new conversation, or a re-run) makes it unclear whether the branch was already submitted, and the blocks since the request are too many to check automatically. It was neither submitted nor skipped. | Check by hand (below), then use the script with `--branch-not-submitted` only if the event is not there. |

A stored cursor that cannot be read at start-up raises `Oracle could not read its stored cursor`:
the oracle looks back only the one-hour window, so a branch, rename or delete sent before that
window and not yet handled is missed with no alert of its own. Find each such request on the
agent (its `BranchRequested` and `MetadataUpdateRequested` events between the last block the
oracle is known to have handled and the start of the window) and re-run it.

### Re-run

From `oracle/`, with the same env file the oracle runs with (the script reads the network, its RPC,
the agent address and the oracle's own database from the environment):

```bash
ENV_FILE=.env.oracle.<env> node scripts/rerun-dropped-request.js --tx <hash> --log <index> --dry-run
ENV_FILE=.env.oracle.<env> node scripts/rerun-dropped-request.js --tx <hash> --log <index>
```

`ENV_FILE` is required: without it, or when it names no file that can be read, the script refuses
(exit `2`) and touches nothing, since the loader would otherwise take a default file that may name
another network or database. Before it reads the event, it prints what it acts on: the network,
its chain id, the agent address and the database's name. Check them. It never prints a host, a
user, a password, a connection string or the RPC address. A client certificate or key given inline
in the `POSTGRES_*` settings is written to a fresh directory of that run under the system temp
directory, readable by the owner only, and removed when the run ends (also when it is stopped with
Ctrl-C, `SIGTERM` or `SIGHUP`; a `kill -9` leaves it, so remove `senseai-rerun-certs-*` from the
temp directory by hand then).

It connects as the `POSTGRES_USER` of that env file, the oracle's own role `senseai_oracle`, so the
password it needs is that role's (Secret Manager `SENSE_AI_ORACLE_SQL_PASSWORD`), not
`sense-ai-core`'s: core's role cannot connect to `oracle_agent` (§12). The env file keeps the
password as a placeholder, so it is read from Secret Manager into the environment of the one
command, the way `rofl-set-secrets.sh` reads it, and never typed, echoed or passed as an argument.
The script builds its connection from `POSTGRES_PASSWORD`, and a value already in the environment
is kept over the env file's empty one:

```bash
POSTGRES_PASSWORD="$(gcloud secrets versions access latest --secret=SENSE_AI_ORACLE_SQL_PASSWORD --project=<gcp-project-id>)" \
  ENV_FILE=.env.oracle.<env> node scripts/rerun-dropped-request.js --tx <hash> --log <index> --dry-run
```

The same prefix goes before the run without `--dry-run`.

It reads the transaction's receipt from the chain and takes the log at that index. It refuses
(exit `2`) unless that log was emitted by this agent and is a `BranchRequested` or a
`MetadataUpdateRequested` with a whole block number; the event name and block come from the chain,
never from the command line. It also exits `2` when a setting is missing or cannot be used,
`POSTGRES_*` included, and names the setting, never its value. When the oracle's record shows the
request done, or a later update of the same conversation applied, it says so and queues nothing
(by the oracle's own rules: see "What the code guarantees" for a branch). Otherwise it queues the
event in the oracle's retry queue (or puts an `exhausted` row back as pending with its attempts
cleared) and prints `queued` or `requeued`. A request already waiting in the queue prints
`already-queued`: its row is marked as asked to run again, so it gets the same notices below, and
keeps its own schedule, which can be hours away after several failed attempts. Exit `1` means a
read (of the chain or of the database) or a write failed; nothing is half done, run it again.

For a branch the script also looks on the chain, every time the records do not show it done: it
reads the agent's `ConversationBranched` events for the new conversation id from the request's
block to the head. One found means the branch is done, and nothing is queued. The lookup is bounded
(see "What the code guarantees"). When the blocks since the request are too many for it, the script
cannot tell, refuses (exit `2`) and queues nothing. Then check by hand:

1. Read the `BranchRequested` event on a block explorer. Its fourth field is the new conversation
   id.
2. Look on the agent's events for a `ConversationBranched` whose new conversation id (its second
   indexed field) is that id, after the request's block.
3. If it is there, the branch is done: do not run it again. If it is not, run the script again with
   `--branch-not-submitted`.

```bash
ENV_FILE=.env.oracle.<env> node scripts/rerun-dropped-request.js --tx <hash> --log <index> --branch-not-submitted
```

The flag is the operator's word that the branch was not submitted. With it the row is queued
carrying that word, and the oracle submits the branch with no chain read of its own. The flag is
refused (exit `2`, nothing queued) for a rename or delete, for a branch the records show done, and
for a branch the script could look up itself: there the code checks the chain and the flag is not
needed.

The oracle's retry pass, the next time it runs once the row is due, reads the event from the chain
again and handles it. Whether a notice is sent is read from the row as it is removed, so a row
marked while an attempt was already running is told too. Once the row is removed from the queue it
sends `RESOLVED: Paid branch handled
on a retry` (or `... rename or delete ...`) with the same fields and the outcome: `done`, `already
done, nothing changed`, or, for a rename or delete, `not applied, a later update of the same
conversation was applied already`. If it fails:

- A re-run whose log is not at its index, or that fails with an error the oracle does not retry, is
  given up at once: `CRITICAL: Paid ... dropped` with reason `not-retryable`.
- A re-run of a branch whose lookup is over the bound is given up at once with reason
  `branch-unclear`, unless it was queued with `--branch-not-submitted`.
- A re-run that fails in a way the oracle retries sends `WARNING: Paid ... re-run failed once,
  retrying` on its first failed attempt, then is retried with a growing wait, up to ten attempts
  (about eight and a half hours in all), and ends with its `RESOLVED:` notice or a
  `retries-exhausted` alert.

Only a request queued to run again (by the script or the SQL below) gets these notices: a row so
queued starts its `last_error` with `[rerun requested]` until it is done or given up again. A
request the oracle queued itself and handled on an ordinary retry was never alerted, and sends
none.

### What the code guarantees

- Only this agent's events are worked on. The queue row is a pointer; the retry pass reads the
  receipt and keeps only a log of the agent's address, of the row's event name, at the row's index.
  For a row the oracle queued itself, when no such log is at that index and the transaction has
  exactly one such log, it takes that one (a reorg moved it). A row queued to run again is never
  taken from another log: it is given up at once, with its alert.
- A rename or delete is applied at most once, and never over a later one: the oracle records the
  position of the newest update applied per conversation and skips one at or before it, before
  anything is uploaded and again inside the transaction lock.
- A branch is submitted at most once: once mined, the branch's own record is written (under a key
  of its own in the same table, apart from any conversation's metadata record), and a branch with
  its own record is skipped at the same two points. Only the branch's own evidence counts: a later
  rename of the new conversation is not proof, since the agent accepts a rename as soon as the
  branch is requested. The record is in the oracle's database, so it holds across retries, re-runs
  and restarts.
- A branch an older version submitted has no record of its own, and once its new conversation was
  renamed, the records cannot tell it from a branch never submitted. In that case, and for every
  re-run of a branch, the oracle reads the agent's `ConversationBranched` events for the new
  conversation id from the request's block to the head, `EVENT_BATCH_SIZE` blocks per query,
  stopping at the first. The script does the same for every branch the records do not show done.
  One found means the branch is done: the oracle writes its own record and skips it, and the script
  queues nothing. None found means it is not done. A read that fails (a head below the request's
  block and an answer that is not a list included) is retried by the oracle, and makes the script
  exit `1`; it is never taken as "not found". No other branch causes a chain read.
- The lookup is bounded: at most 120 log queries (`MAX_BRANCH_LOOKUP_CALLS` in
  `oracle/src/oracleState/branchRecord.js`), 100 ms apart, so it ends well within a minute. At the
  default `EVENT_BATCH_SIZE` of 2000 that is 240,000 blocks; at 10, it is 1,200. A query that fails
  is read again, with waits of 1, 2, 4 and 8 s at most for the whole lookup; then the lookup fails
  as a read. A range that needs more queries is not read at all: the answer is "cannot tell",
  which is never taken as done and never as not done. The oracle gives such a branch up at once,
  with the `branch-unclear` alert; the script refuses it unless `--branch-not-submitted` is given.
- Two cases the record does not cover: the record's write failed after the branch was mined
  (Sentry, `site: metadata_order_record`; the process still holds it until it restarts, or until
  10,000 newer updates have been applied in that process), or the process stopped between the
  branch being mined and the record being written. To the records, a branch mined but not recorded
  looks like one never submitted. Inside the bound the code checks the chain on every re-run of a
  branch, so this is caught. Over the bound it cannot be: before re-running any branch there,
  check on a block explorer for the agent's `ConversationBranched` event for that new conversation
  id (the fourth field of the `BranchRequested` event) after the request, as above. If it has one,
  the branch is done: do not re-run it.
- A branch never overwrites a rename. The subgraph creates the new conversation from the first
  `ConversationBranched` for it and ignores any later one, so a branch submitted twice changes
  nothing shown. A rename applied before its branch was submitted (possible when the branch was
  dropped) is ignored by the subgraph, because the conversation did not exist yet: once the branch
  is run again, the conversation shows the branch's own title, "Branch of ...". The user can rename
  it again; refund the first rename's fee if they ask (the script reports that rename as already
  done, so it cannot be run again).

### SQL fallback

Only when the script cannot reach the database. In the oracle's `oracle_agent` database, connected
as `senseai_oracle` (its group owns the table; core's `senseai` cannot connect there, §12), with the
chain id, the agent address in lower case, the transaction hash in lower case, the log index, the
event name (`BranchRequested` or `MetadataUpdateRequested`) and the block, all read from the
transaction on a block explorer:

```sql
INSERT INTO oracle_state.oracle_failed_jobs AS j
  (chain_id, contract_address, transaction_hash, log_index, event_name, block_number,
   status, attempts, next_attempt_at, last_error)
VALUES (<chain id>, '<agent>', '<tx hash>', <log index>, '<event name>', <block>,
        'pending', 0, now(), '[rerun requested]')
ON CONFLICT (chain_id, contract_address, transaction_hash, log_index)
DO UPDATE SET status = 'pending',
  attempts = CASE WHEN j.status = 'exhausted' THEN 0 ELSE j.attempts END,
  next_attempt_at = CASE WHEN j.status = 'exhausted' THEN now() ELSE j.next_attempt_at END,
  last_error = '[rerun requested]',
  event_name = EXCLUDED.event_name,
  block_number = EXCLUDED.block_number,
  updated_at = now();
```

This does what the script's write does: a new row due now, an `exhausted` row back to pending with
its attempts cleared, and a row already waiting marked and left on its schedule. Nothing here checks
the event first. The oracle still does: a row that names no such event at that log index is given
up at once, with its alert. Keep `last_error` as written: it marks the row as a re-run, which is
what sends the notices above and holds the row to its exact log. The already-done checks above
still apply, the chain lookup for a branch included. For a branch over the lookup's bound, and only
after the check by hand found no `ConversationBranched` event, write
`'[rerun requested][branch not submitted]'` in both places instead: that is what
`--branch-not-submitted` writes.

### Manual refund

When the request cannot or should not be run again:

1. Read the request's transaction receipt (block explorer, or `cast receipt <hash>`). The escrow's
   `DirectPaymentProcessed(user, amount)` event in it gives the payer and the fee. Both are
   indexed: `user` is its second topic, `amount` its third.
2. The treasury's owner sends `amount` of the fee token from the treasury to `user`.
3. Record the refund's transaction hash next to the original request's hash.

---

## 11. One oracle per agent

Only one oracle process answers for a chain and an agent contract. Two would share the signer
and the state in the `oracle_agent` database, run each prompt's model twice, and the second one's
start-up would empty the conversation rooms of answers the first has in flight. So the oracle
holds a PostgreSQL session-level advisory lock for its chain and agent
(`oracle/src/oracleState/processLock.js`) on the `oracle_agent` database while it runs. It takes it
right after reading the chain id, before it starts the agent, sweeps the agent database, reads its
role, beats, publishes its key or reads the chain cursor. Where the oracle has no database (the
file state backend) no lock is taken. A waiting process has already started its stream server and
its storage client (both start before the lock); it serves no answers and stores nothing.

**What the lock covers, and what it does not.**
- Every process for an agent must use the same database (`POSTGRES_AGENT_DATABASE`, the same
  instance): the lock means nothing across databases, and two processes pointed at two databases
  would both answer.
- It needs a connection that keeps one server session for its whole life. A pooler in transaction
  mode (PgBouncer, or a managed pooler) in front of Postgres would defeat a session lock. None is
  used today: the oracle connects straight to the instance.
- Work starts under the transaction lock only after a lock check no older than 15 s, and the
  lock is asked again right before each transaction is handed to the wallet, also after the
  event loop was stopped (a suspended machine).
- Once the process knows the lock is gone it takes no new work, hands no further transaction to
  the wallet and saves no cursor. It lets a transaction already handed over finish under one 5 s
  bound, and exits with status 1.
- A session lock is not a fencing token: a transaction already handed to the wallet is not
  recalled. The contract refuses a second answer to one prompt (`JobAlreadyFinalized`) and a
  second branch to one id; the cost is the model run.

**What the lock is.** `pg_try_advisory_lock(1397050963, <key>)`: the first number is the fixed
class `"SENS"`, the second the first four bytes of sha256 of `senseai-oracle-process`, the chain
id and the agent address in lower case, one per line, read as a signed integer. The log prints both
(`key 1397050963,…`). It sits on its own connection (application name `senseai-oracle-lock`),
never one from a pool.

**What an operator sees when a second machine starts for the same agent.** The new process logs
`[ProcessLock] Waiting for the lock for chain … and agent … (key …): another session holds it. This
process answers nothing, submits nothing and changes nothing in the database; it asks again every
10 s.`, then the same line at most once a minute, and asks every 10 s. If it is still refused 90 s
after the first refusal it raises `CRITICAL: Another session holds this oracle's process lock`, and
again every hour while it waits. It sends no heartbeat. When the session that holds the lock ends,
the waiting process takes the lock at its next ask, logs `[ProcessLock] Holding the lock … after
waiting N s` and, if it had alerted, sends `RESOLVED: This oracle now answers for this agent`.
A process that waits answers nothing, so a second machine is not an emergency: decide which machine
is to answer. To have the waiting one answer instead, end the holder's session
(`pg_terminate_backend`, below). Do not use `oasis rofl machine stop` on a machine you will need
again: on a testnet machine it terminated the machine (see Lessons learned), and how it behaves on
a mainnet machine has not been measured. Give up a machine that way only on the owner's word,
knowing its lease is lost, and never
the core mainnet machine. Never `oasis rofl machine release`.

To see who holds it:

```sql
SELECT l.pid, a.usename, a.application_name, a.client_addr, a.backend_start, a.state_change
FROM pg_locks l JOIN pg_stat_activity a USING (pid)
WHERE l.locktype = 'advisory' AND l.classid::int = 1397050963 AND l.objsubid = 2;
```

The holder is usually another oracle process (application name `senseai-oracle-lock`), but any
session that can connect to the database (the oracle's role `senseai_oracle`, or an admin) can take
the lock, and the application name is whatever the
client chose; the user name and the client address say more. To end a holder whose machine is known
to be gone: `SELECT pg_terminate_backend(<pid>);`, run as the oracle's database role
(`senseai_oracle`) or an admin.
Check the pid first: ending a live holder makes that oracle exit, and every prompt it had in flight
is run again. The waiting process takes over at its next ask.

**Takeover time after the holder stops.**

| How the holder stops | When the database frees the lock | When the next process holds it |
| --- | --- | --- |
| Its process exits or its container is stopped (the kernel closes the socket) | at once | at its next ask: within 10 s, or at once if it is just starting |
| Its machine is gone without closing the socket (`rofl machine restart` that kills the VM, a lost machine) | about 25 s after the last packet the database had from it: keep-alive probes from 10 s of silence, every 5 s, the socket closed by `tcp_user_timeout` at 25 s | **within 45 s**: 25 s, at most 10 s to the next ask, at most 10 s to connect |
| The same, with something between the oracle and the database that keeps the server's socket open | at most 60 s after the holder's last query (`idle_session_timeout`) | within 80 s |

After `oasis rofl machine restart` the new oracle process starts about 74 s after the restart
transaction (Base Sepolia warm run, sense-ai-e2e `BASE_SEPOLIA_VERIFICATION.md`), so the lock is
normally free when it first asks and the restart costs no more time than before. The times above
rest on the five settings the holder sets on its own session once it has the lock
(`tcp_keepalives_idle=10`, `tcp_keepalives_interval=5`, `tcp_keepalives_count=3`,
`tcp_user_timeout=25000`, `idle_session_timeout=60000`; any role may set them for its own
session). The oracle reads them back and logs what is in force (§5). A setting that is not in force
is logged by name, raises one `WARNING: Oracle lock takeover may take longer than documented`, and
the lock is held all the same: one process still answers, but a vanished holder can then keep the
lock for as long as the database takes to notice by itself (with the operating system's default
keep-alive, two hours or more), and the way out is `pg_terminate_backend` above.

**When the holder loses the lock.** The holder sends a check every 10 s (counted from the sending
of the one before), on the lock's connection, that its session still holds it, each check bounded at
5 s, and listens for the connection ending.
- The connection ends or errors, or a check finds the lock not held: the lock is lost at once.
- A check does not answer within 5 s: it checks once more at once, and the lock is lost if that one
  does not answer either. The last answered statement is sent at T; the next check is given up at
  T + 15 s and the second at T + 20 s.
- Before work starts under the transaction lock, again right before each transaction is handed
  to the wallet, and before each save of the chain cursor: when the last check that found the
  lock held was sent 15 s ago or more (10 + 5, on a monotonic clock), the process sends one check
  first, with the same rules, and goes on only when it finds the lock held. A holder whose checks
  run on time never pays for this. A process whose event loop stopped (a suspended machine)
  therefore checks before it sends anything that was waiting; a stall alone is not a loss.

From the moment it knows, the process takes no new work and hands no further transaction to the
wallet: an event's handling and a retry stop with no alert and nothing queued or counted, the poll
loop runs no further pass, and the chain cursor is not saved (by the poll loop, the catch-up or
anything else), so the next holder resumes before the work this process could not finish. It ends
the lock's connection at that moment, so the database frees the lock then. It raises `CRITICAL: Oracle lost its process lock` (with the kind of failure
only) and, beside it, lets a transaction already handed to the wallet finish and record its
outcome and flushes its error reports; all of that shares one 5 s bound, and then it exits with
status 1 (also when anything in between fails). A transaction still being sent after those 5 s is
cut off by the exit; if it is mined, the next holder finds the
answer's job finalized, finds a branch on the chain within its lookup bound, or sends a rename or
delete again (the same update, a second network fee). A retry job it had claimed waits out its
15-minute lease before the next holder takes it. Every compose file restarts the container on
failure, and the new process waits for the lock like any other. Each loss is a restart: every prompt
in flight is run again, and a connection that keeps failing makes the oracle restart each time.

**When the database cannot be used at start.**
- It cannot be reached (refused, timed out, unreachable, a name that does not resolve, a server
  starting up or shutting down, too many connections or another shortage of resources, a lock
  statement the server cancelled for its statement timeout): the process waits as above, asks every 10 s,
  raises `CRITICAL: Oracle cannot reach its database to take its lock` after 90 s and then hourly,
  and never answers without the lock.
- It refuses the connection's settings (a wrong password or user, an unknown database, a missing
  privilege, a certificate it or the TLS layer refuses, a certificate file that cannot be read, a
  connection string that does not parse): the start fails with the failure's kind only and the
  process exits with status 1, as a bad setting did before the lock was taken first.

**Localnet e2e.** The sense-ai-e2e localnet runs the oracle on its own Postgres, so the lock is
taken there too. `start-oracle.sh` stops the old oracle before starting the new one, which frees
the lock at once. An oracle left running from another run on the same database and agent address
(a localnet redeploy puts the agent at the same address) makes the new one wait: its log says so,
and its stream server still answers `/health`, so bring-up reads it as started and the specs then
time out. Stop the stray oracle.

---

## 12. Database roles

The oracle and `sense-ai-core` share one Cloud SQL instance and its `senseai` database, so the
shared data is gathered once. They connect as two roles with two passwords: core as `senseai`
(Secret Manager `SENSE_AI_APP_SQL_PASSWORD`), the oracle as `senseai_oracle` (Secret Manager
`SENSE_AI_ORACLE_SQL_PASSWORD`). `senseai_oracle` is a login made by Terraform in the
Infrastructure repository and a member of the NOLOGIN group `senseai_oracle_group`, made in SQL
below; a user created with a custom database role is not given `cloudsqlsuperuser`. The group owns
the oracle's `oracle_agent` database and everything in it, and in `senseai` holds only what the
oracle uses: it reads `market_news`, `asset_directory`, `sentiment_history` and
`macro_sentiment_history`, fills the sentiment cache (`INSERT … ON CONFLICT DO UPDATE SET metrics`)
and records its activity in `daily_activity`. Core holds no grant on `oracle_agent`, and its role is
not in `cloudsqlsuperuser` either: step 4 takes it out.

Every step below is the owner's, run from a prepared clip: the SQL, the Terraform apply, the env
file edit and every ROFL update or deploy. SQL runs as `postgres` unless a step says otherwise.

**Step 0, read-only, on each instance.** What exists and who owns it:

```sql
SELECT datname, pg_get_userbyid(datdba) AS owner, datacl FROM pg_database WHERE datname IN ('senseai','oracle_agent');
SELECT rolname, rolcreaterole, rolcreatedb, rolinherit FROM pg_roles WHERE rolname IN ('senseai','postgres');
SELECT r.rolname, pg_has_role('senseai', r.oid, 'MEMBER') FROM pg_roles r
 WHERE r.rolname IN ('cloudsqlsuperuser','pg_signal_backend','pg_read_all_data','pg_read_all_stats');
-- in oracle_agent:
SELECT nspname, pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname IN ('public','migrations','oracle_state');
SELECT n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname IN ('public','migrations','oracle_state') ORDER BY 1,2;
SELECT extname, pg_get_userbyid(extowner) FROM pg_extension;
SELECT * FROM pg_default_acl;
```

**Step 1, before the Terraform apply.** The provider documents that a custom database role must
exist before it is assigned, so the apply fails while the group is missing. Terraform does not read
`database_roles` back from the instance either, so a membership changed later in SQL does not show
as drift: check it with step 2's checks, not with a plan.

```sql
CREATE ROLE senseai_oracle_group NOLOGIN NOCREATEDB NOCREATEROLE;
```

**Step 2, after the Terraform apply.** Check that `senseai_oracle` has `rolcreaterole = f`,
`rolcreatedb = f` and `rolinherit = t`, is a member of `senseai_oracle_group` and is not a member
of `cloudsqlsuperuser`. Then, connected to `senseai` as `senseai` (the running services are not
affected):

```sql
GRANT CONNECT ON DATABASE senseai TO senseai_oracle_group;
GRANT USAGE ON SCHEMA senseai TO senseai_oracle_group;
GRANT SELECT ON senseai.market_news, senseai.asset_directory, senseai.sentiment_history, senseai.macro_sentiment_history TO senseai_oracle_group;
GRANT INSERT, UPDATE (metrics) ON senseai.sentiment_history TO senseai_oracle_group;
GRANT INSERT ON senseai.daily_activity TO senseai_oracle_group;
```

No default privileges: they would also reach tables the oracle does not use, such as `rate_limits`.

**Step 3, an `oracle_agent` that `senseai` owns today: hand it to the group.** Four parts, each on
its own connection. `REASSIGN OWNED` is not used: it would reach `senseai`'s objects in every
database.

3a, as `postgres`, connected to `postgres`: lend `senseai` the group for the hand-over only.

```sql
GRANT senseai_oracle_group TO senseai;
```

3b, as `senseai`, connected to `oracle_agent`, in one transaction (`psql --single-transaction
-v ON_ERROR_STOP=1`), so an error leaves everything as it was. The revokes run while `senseai`
holds the group, so as the database's owner; the check at the end raises if anything outside the
system schemas is still owned by `senseai` (extension members aside), which rolls the whole
hand-over back.

```sql
ALTER DATABASE oracle_agent OWNER TO senseai_oracle_group;
DO $handover$
DECLARE r record;
BEGIN
  FOR r IN SELECT n.nspname FROM pg_namespace n
           WHERE n.nspowner = 'senseai'::regrole
             AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema' LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO senseai_oracle_group', r.nspname);
  END LOOP;
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relowner = 'senseai'::regrole
             AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
             AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO senseai_oracle_group', r.obj);
  END LOOP;
  -- Sequences owned by a column follow their table; only free-standing ones are moved here.
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relowner = 'senseai'::regrole AND c.relkind = 'S'
             AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i', 'e')) LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO senseai_oracle_group', r.obj);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS obj FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.proowner = 'senseai'::regrole
             AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO senseai_oracle_group', r.obj);
  END LOOP;
  FOR r IN SELECT t.oid::regtype AS obj FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE t.typowner = 'senseai'::regrole AND t.typtype IN ('e', 'd')
             AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e') LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO senseai_oracle_group', r.obj);
  END LOOP;
END
$handover$;
-- Run by senseai while it holds the group, so as the database's owner. Afterwards only the group
-- (and so the oracle's login) can connect: postgres cannot either, until it is lent the group.
REVOKE ALL ON DATABASE oracle_agent FROM PUBLIC;
REVOKE ALL ON DATABASE oracle_agent FROM senseai;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
-- Nothing may be left owned by senseai here, extension members aside. An error rolls all of it back.
DO $check$
DECLARE left_over int;
BEGIN
  SELECT count(*) INTO left_over FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relowner = 'senseai'::regrole
     AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i', 'e'));
  IF left_over > 0 THEN RAISE EXCEPTION '% objects in oracle_agent are still owned by senseai', left_over; END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner = 'senseai'::regrole AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema') THEN
    RAISE EXCEPTION 'a schema in oracle_agent is still owned by senseai';
  END IF;
  RAISE NOTICE 'oracle_agent: nothing left owned by senseai';
END
$check$;
\echo '== owners after the hand-over'
SELECT pg_get_userbyid(datdba) AS database_owner FROM pg_database WHERE datname = 'oracle_agent';
SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema' ORDER BY 1;
\echo '== default privileges left in oracle_agent (expected: none; any row for senseai needs removing by hand)'
SELECT pg_get_userbyid(defaclrole) AS for_role, defaclnamespace::regnamespace AS in_schema, defaclobjtype, defaclacl FROM pg_default_acl;
```

3c, as `postgres`, connected to `postgres`, whether 3b passed or failed: take the group back.

```sql
REVOKE senseai_oracle_group FROM senseai;
\echo '== senseai must no longer be a member of the group (expected: f)'
SELECT pg_has_role('senseai', 'senseai_oracle_group', 'MEMBER') AS senseai_in_group;
```

3d, as `postgres`, connected to `postgres`, only after 3b passed: end `senseai`'s sessions there and
check who may connect.

```sql
\echo '== sessions of senseai on oracle_agent, ended now'
SELECT pid, application_name, pg_terminate_backend(pid) AS ended FROM pg_stat_activity WHERE datname = 'oracle_agent' AND usename = 'senseai';
\echo '== who may connect to oracle_agent (expected: senseai f, senseai_oracle t)'
SELECT has_database_privilege('senseai', 'oracle_agent', 'CONNECT') AS senseai_connect,
       has_database_privilege('senseai_oracle', 'oracle_agent', 'CONNECT') AS oracle_connect,
       pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = 'oracle_agent';
```

After the hand-over `postgres` cannot connect to `oracle_agent` either. An admin who needs to (an
extension, a look) lends itself the group first, `GRANT senseai_oracle_group TO postgres;`, and
takes it back after (`REVOKE senseai_oracle_group FROM postgres;`); it may, because it is in
`cloudsqlsuperuser` (step 4 says what that gives). Extensions stay owned by whoever created them (no
`ALTER EXTENSION … OWNER`); once `senseai` cannot connect to `oracle_agent` that changes nothing.

This sequence was rehearsed on a local PostgreSQL laid out like Cloud SQL (`postgres` and `senseai`
as non-superusers with CREATEROLE and CREATEDB, members of a `cloudsqlsuperuser` role, and
`oracle_agent` owned by `senseai`): the hand-over, a second run that changes nothing, the oracle
migrating and taking its lock as `senseai_oracle`, its two shared writes and the fresh-database
block. That is stock PostgreSQL's rules. Cloud SQL's `cloudsqlsuperuser` does not behave the same,
which is why step 4 exists and why the proofs below are run on the instance.

**A fresh `oracle_agent`** (an instance that has none yet), as `postgres`, in place of step 3, run
with `psql -v ON_ERROR_STOP=1` like the others:

```sql
GRANT senseai_oracle_group TO postgres; CREATE DATABASE oracle_agent OWNER senseai_oracle_group;
\c oracle_agent
CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS fuzzystrmatch; CREATE EXTENSION IF NOT EXISTS pgcrypto;
REVOKE ALL ON DATABASE oracle_agent FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE senseai_oracle_group FROM postgres;
```

The oracle creates the three extensions at every boot only if they are missing, and its role
cannot create them, so they are made here. Optional: `ALTER ROLE senseai_oracle CONNECTION LIMIT
60` (the oracle uses up to 26 connections, and two processes overlap during a takeover, §11).

**Step 4, after step 3 or the fresh database block, and before the proofs: core's role leaves
`cloudsqlsuperuser`.** Cloud SQL puts every built-in user created through its API or console
without database roles into the role `cloudsqlsuperuser`, with the attributes CREATEROLE and
CREATEDB ([About PostgreSQL users and roles](https://cloud.google.com/sql/docs/postgres/users),
read 2026-12-23). On Cloud SQL a member of `cloudsqlsuperuser` administers every other role, though
`pg_auth_members` holds no row that says so: it can grant itself `senseai_oracle_group` and change
the password of `senseai_oracle`. `cloudsqlsuperuser` also holds `pg_signal_backend`, so its members
can end other roles' sessions. While core's role is a member, the two roles are not separate. Stock
PostgreSQL 16 refuses both the grant and the password change, so a local PostgreSQL cannot show
this: only the instance proves it.

Three parts, each on its own connection, each with `psql -v ON_ERROR_STOP=1`, and each safe to run
again. Never before step 3: the `ALTER DATABASE` in 3b needs CREATEDB, which core's role no longer
has after 4b.

4a, as `senseai`, connected to `senseai`. Core's role becomes the owner of its own database and then
leaves `cloudsqlsuperuser`. Owning the database directly keeps every right core uses there: its
schemas, schema `public`, creating a schema, temporary tables. The ownership goes first, because
changing it needs CREATEDB and membership of `cloudsqlsuperuser`. The revoke is skipped when core's
role has already left, since it could not run it then.

```sql
ALTER DATABASE senseai OWNER TO senseai;
SELECT pg_has_role('senseai', 'cloudsqlsuperuser', 'MEMBER') AS in_group \gset
\if :in_group
  REVOKE cloudsqlsuperuser FROM senseai;
\endif
```

4b, as `postgres`, connected to `postgres`. Core's role cannot do this itself: once out of
`cloudsqlsuperuser` it is refused.

```sql
ALTER ROLE senseai NOCREATEROLE NOCREATEDB;
```

4c, as `senseai_oracle`, connected to `oracle_agent`. Cloud SQL's template gives `cloudsqlsuperuser`
USAGE and CREATE on schema `public` of every database. The oracle's login may revoke them: schema
`public` belongs to `pg_database_owner`, which after step 3 is the oracle's group, and the login is
a member of it.

```sql
REVOKE ALL ON SCHEMA public FROM cloudsqlsuperuser;
```

To undo the change to core's role, as `postgres`, connected to `postgres`:

```sql
GRANT cloudsqlsuperuser TO senseai;
ALTER ROLE senseai CREATEROLE CREATEDB;
```

The undo makes core's role an administrator of the oracle's roles again, so the proofs fail until 4a
and 4b are run again. The undo is of core's role only. The database `senseai` stays owned by core's
role, which takes nothing from anyone, and 4c is not undone: schema `public` of `oracle_agent` is
the oracle's, and nobody else needs a right on it. Both statements were tried on a Cloud SQL instance after this step, as `postgres`, in a
transaction that was rolled back: inside it core's role administered the oracle's login again.

After this step a new role on the instance is an administrator's step, done as `postgres`: core's
role can no longer create one. Extensions in `senseai`, as measured on a Cloud SQL PostgreSQL 16
instance after this step (each in a transaction that was rolled back):

- Core's `CREATE EXTENSION IF NOT EXISTS` passes for an extension that is already installed.
- Core's role owns its database, so it can still create a trusted extension that is not installed
  (`hstore` was the one tried). It is refused one that is not trusted (`pg_stat_statements`:
  "Must be superuser to create this extension"); `pg_available_extension_versions` says which are
  trusted, and on Cloud SQL `vector` is not.
- `postgres` creates either kind, though it holds no CREATE on the database.
- `ALTER EXTENSION vector UPDATE` is refused to both: to core's role, which owns the extension
  ("Must be superuser to update this extension"), and to `postgres`, which does not own it. Not
  tried: the update by core's role with this step undone, or by `postgres` as a member of `senseai`.
  Try either in a transaction first, and run the proofs after.

A user created again through the Cloud SQL API without database roles is put back into
`cloudsqlsuperuser`, so run step 4 and the proofs again whenever `senseai` is created again that
way.

**Roll-out on the Base Sepolia instance** (the `local` Terraform environment; the oracle runs on
the `base-mainnet` app through the `sepolia-on-mainnet` scripts):

1. Step 0 and step 1.
2. `terraform apply` in `environments/local` of the Infrastructure repository, then step 2. The
   running oracle is not affected.
3. Set `POSTGRES_USER=senseai_oracle` below the delimiter in `oracle/.env.oracle.base-testnet`.
   Build the image from `main`, then `rofl:set:sepolia-on-mainnet` (it fetches both Secret
   Manager values before writing anything and stops if it cannot; it prints a `ROLE CHANGE` line,
   which asks for the new bundle), `rofl:build:sepolia-on-mainnet` and the `rofl update`.
4. With no machine rented (the usual case at the start of a pass), run step 3 now and deploy:
   there is no gap. With a machine running, `rofl deploy`: the machine restarts the container with
   the new settings, the oracle connects as `senseai_oracle`, which does not own the tables yet, so
   its migration fails and the compose restarts it. Run step 3 at once (the old container is gone,
   so no `senseai` session is left on `oracle_agent`); the next restart boots clean. Prompts paid
   in those minutes are answered on catch-up from the stored cursor, inside the one-hour refund.
5. Step 4, then the proofs below.
6. Rotate `sense-ai-core`'s password: until the cut-over the oracle's ROFL secrets held it. Through
   Terraform (`random_password.sense_ai_app` replaced in `environments/local`), then core's own
   `rofl:set` and a restart of the same core machine. Then the SQL proofs once more. Measured on the
   Base Sepolia instance on 2026-12-28, after step 4: Terraform replaced the password and the
   secret version and updated the user in place, and that did not put core's role back into
   `cloudsqlsuperuser`. Every one of those proofs passed straight after, so step 4 was not
   needed again. Not measured: core's restart on the new password, a rotation on the production
   instance, and a password changed outside Terraform. If a proof fails, run step 4 again before
   going on.

**Roll-out on the production instance:** step 0 and step 1 before the Infrastructure change is
promoted to the `prod` branch (the pipeline's apply fails while the group is missing); the
promotion; step 2; step 3, or the fresh database block; step 4; then
`rofl:init:cloud-sql:base-mainnet` and `rofl:set:base-mainnet` with
`POSTGRES_USER=senseai_oracle` in `oracle/.env.oracle.base-mainnet`,
`rofl:build:base-mainnet` and the `rofl update`; the same proofs; last, `sense-ai-core`'s password
rotated as in step 6 above (a pull request that replaces `random_password.sense_ai_app` in
`environments/prod`, applied by the pipeline, then core's `rofl:set` and a restart of the same
core machine), and the SQL proofs once more.

**Proofs.**
- The boot line `[Postgres] agent database oracle_agent as senseai_oracle; shared grants ok`, and
  `[ProcessLock] Holding the lock`. A `[Postgres] WARNING: … shared grants missing: …` line names
  each grant to add (step 2). The same line ends `; shared tables changed: <table> (trigger | rule
  | row security | not a table)` when one of the five shared tables the oracle uses is not a plain
  table or has a trigger, a rule or row security; the oracle's statements on those tables run
  whatever is attached to them, so find out why before going on.
- Cloud SQL's `postgres.log` shows `connection authorized: user=senseai_oracle database=oracle_agent`
  and none for `user=senseai database=oracle_agent`.
- As `senseai`, connecting to `oracle_agent` is refused.
- In `senseai`, as `senseai`, each of these fails (each rolled back, the password a dummy):
  `BEGIN; GRANT senseai_oracle_group TO senseai; ROLLBACK;`,
  `BEGIN; ALTER ROLE senseai_oracle PASSWORD 'dummy'; ROLLBACK;`, `SET ROLE senseai_oracle;`,
  `SET ROLE senseai_oracle_group;` and `BEGIN; CREATE ROLE zz_probe_role; ROLLBACK;`.
  If any succeeds, the two roles are not separate on this instance: stop, and run step 4 (again)
  before going on.
- In `senseai`, as `senseai`, core's role is not in `cloudsqlsuperuser`, administers neither of the
  oracle's roles, cannot end other roles' sessions and may not connect to `oracle_agent`. Expected:
  `f` in every column.

```sql
SELECT pg_has_role('senseai', 'cloudsqlsuperuser', 'MEMBER') AS in_cloudsqlsuperuser,
       pg_has_role('senseai', 'senseai_oracle', 'MEMBER WITH ADMIN OPTION') AS admin_of_oracle_login,
       pg_has_role('senseai', 'senseai_oracle_group', 'MEMBER WITH ADMIN OPTION') AS admin_of_oracle_group,
       pg_has_role('senseai', 'pg_signal_backend', 'USAGE') AS may_end_sessions,
       has_database_privilege('senseai', 'oracle_agent', 'CONNECT') AS may_connect_to_oracle_agent;
```
- In `senseai`, as `senseai`, core's role can still do its own work. Run with
  `psql -v ON_ERROR_STOP=1`. Expected: no error (each extension is already installed, so each is
  skipped with a notice). It is one transaction, rolled back, so nothing is kept.

```sql
BEGIN;
SELECT count(*) FROM senseai.market_news;
CREATE TABLE senseai.zz_probe (id int PRIMARY KEY);
CREATE TABLE public.zz_probe (id int PRIMARY KEY);
CREATE SCHEMA IF NOT EXISTS senseai;
CREATE SCHEMA zz_probe;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;
CREATE TEMP TABLE zz_probe_temp (id int);
ROLLBACK;
```
- In `senseai`, as `senseai_oracle`, `SELECT count(*) FROM senseai.market_news;` answers and
  `SELECT 1 FROM senseai.rate_limits LIMIT 1;` is refused.
- `SELECT has_table_privilege('senseai_oracle','senseai.rate_limits','SELECT');` is false.
- As `senseai_oracle`, connected to `oracle_agent`, nobody but the group, the oracle's login and
  `pg_database_owner` (the database's owner, so the group) owns anything or holds a privilege on
  the database, its schemas, its tables, views and sequences, or in its default privileges. An
  object an extension made is left out. Expected: no rows. Until 4c has run it lists one: schema
  `public`, `cloudsqlsuperuser`, CREATE and USAGE.

```sql
WITH allowed AS (
  SELECT oid FROM pg_roles WHERE rolname IN ('senseai_oracle_group', 'senseai_oracle', 'pg_database_owner')
), held AS (
  SELECT 'database' AS on_what, d.datname::text AS name, a.grantee, a.privilege_type
    FROM pg_database d, LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
   WHERE d.datname = current_database()
  UNION ALL
  SELECT 'database', d.datname::text, d.datdba, 'OWNER' FROM pg_database d WHERE d.datname = current_database()
  UNION ALL
  SELECT 'schema', n.nspname::text, a.grantee, a.privilege_type
    FROM pg_namespace n, LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
   WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT 'schema', n.nspname::text, n.nspowner, 'OWNER'
    FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT 'relation', c.oid::regclass::text, a.grantee, a.privilege_type
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
         LATERAL aclexplode(coalesce(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END::"char", c.relowner))) a
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
     AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = c.oid AND x.deptype = 'e')
  UNION ALL
  SELECT 'default privileges', pg_get_userbyid(d.defaclrole), a.grantee, a.privilege_type
    FROM pg_default_acl d, LATERAL aclexplode(d.defaclacl) a
)
SELECT on_what, name,
       CASE WHEN grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(grantee) END AS holder,
       string_agg(DISTINCT privilege_type, ', ' ORDER BY privilege_type) AS holds
  FROM held
 WHERE grantee NOT IN (SELECT oid FROM allowed)
 GROUP BY 1, 2, 3
 ORDER BY 1, 2, 3;
```
- The smoke test answers with non-empty sources (the Brain reads the shared cache), and a
  `platform = 'oracle'` heartbeat row arrives in `senseai.daily_activity` one interval after boot.

**Going back.** Fix a missing grant (step 2) rather than reverting. A full revert to the shared
role is a setting: `POSTGRES_USER=senseai` below the delimiter in the env file, written exactly
(a space anywhere is refused, since the compose would keep it), and
`GRANT senseai_oracle_group TO senseai;` so core's role reaches the group's tables. Then `rofl:set`
and `rofl:build`, each with `ORACLE_SHARED_DB_ROLE_ACCEPTED=1` in the shell (on a Base deployment
both refuse `senseai` without it and print one warning line with it; `rofl:set` fetches the password
of the role the env file names, `SENSE_AI_APP_SQL_PASSWORD` for `senseai`, and prints a
`ROLE CHANGE` line asking for the new bundle), and the `rofl update`. No branch and no new image.

**What to run again.**
- After a change to the shared schema in `sense-ai-core` (a table dropped and created again loses
  its grants, quietly): step 2. The next boot's `[Postgres]` line shows a grant that is missing.
- After a restore of the instance from a backup or a point-in-time recovery (kept seven days): the
  restored data has the old owners and grants, so step 3, step 2 and step 4, then the proofs.
- After the user `senseai` is created again through the Cloud SQL API or console without database
  roles: step 4, then the proofs.
- After a rotation of the oracle's password: see step 2 of "A fresh pair on the `base-mainnet`
  app". After a rotation of core's: the SQL proofs (step 6 of the Base Sepolia roll-out above).

---

## Mainnet is not deployed yet — builds are blocked on purpose

### Verification run: Sepolia config on the mainnet ROFL app (`sepolia-on-mainnet`)

Sapphire **testnet** machines are `playground_short` (~1 h) and cannot host a multi-day
soak, so the full-stack verification runs the **Base Sepolia** oracle config on a **Sapphire
mainnet** machine under the `base-mainnet` deployment. The `*:sepolia-on-mainnet` scripts
exist for exactly this: they read `oracle/.env.oracle.base-testnet` / `compose.base-testnet.yaml` but
target the `base-mainnet` app. Rules that fell out of doing it:

- **Build with `rofl:build:sepolia-on-mainnet`, never `rofl:build:base-mainnet`** for this
  run. The latter bundles `compose.base-mainnet.yaml`, which is still a placeholder
  template, so its preflight fails on purpose (see below).
- Every on-chain step (`rofl update`, `rofl deploy`, `machine logs`) needs the
  `oasis_mainnet` passphrase. Run them through the keychain wrapper
  `scripts/oasis-unlock.exp` (`expect scripts/oasis-unlock.exp rofl update --deployment base-mainnet --account oasis_mainnet --gas-limit 200000`).
- `rofl deploy` **reuses `deployments.base-mainnet.machines.default.id`** when it is set, so a
  rebuild + update + deploy cycle costs gas only, no new rental. Commit the write-back
  (`rofl.yaml` enclave IDs and machine id) on a manifest branch after every cycle.
- Medium offer on the mainnet provider: 2 ROSE/h, 1,000 ROSE/month, **10000 MiB storage**.
  Note the lease expiry from `oasis rofl machine show` (paid-until) and top up before it lapses.
- Switch-over for the real mainnet: re-run `rofl:init:cloud-sql:base-mainnet` and
  `rofl:set:base-mainnet` WITHOUT the override so the deployment picks up the production GCP
  project (`<gcp-project-id>`). The whole procedure, in order, is "Base mainnet oracle, in
  order" below.
  The oracle's keys need no setting: the ROFL key service makes them with the chain id and the
  agent address in their key ids (`oracle/src/oracleKeys.js`), so the mainnet pair gets its own
  signer and encryption key.

**The keys belong to the app and the agent together.** The key service gives the same key for
the same app and key id (`oracle/src/oracleKeys.js`), and the key id names the chain and the
agent. So the ROFL app that first boots the oracle for a pair is that pair's app from then on.
Serving the pair from another app gives another signer and another encryption key: the new
signer needs the oracle role (§1.2 step 6), it publishes its own key on the agent, and the dApp
needs a build with the new `VITE_ORACLE_PUBLIC_KEY`.

#### A fresh pair on the `base-mainnet` app, in order

This is the Base Sepolia procedure: it pushes the Base Sepolia settings to the `base-mainnet`
app. For a Base mainnet pair follow "Base mainnet oracle, in order" below instead.

All from the repo root. The pair itself is deployed and listed first (§1.2 steps 0 to 4). If
the app still serves an old pair, close and drain that pair first (see "Moving prompts to a new
agent and escrow" under Lessons learned).

1. **Settings.** In `oracle/.env.oracle.base-testnet` (the file the `sepolia-on-mainnet` scripts
   read: they push the Base Sepolia settings to the `base-mainnet` app), below the delimiter, set
   `AI_AGENT_CONTRACT_ADDRESS` to the new agent: it is the only pair address the oracle reads.
   Set `AI_AGENT_ESCROW_CONTRACT_ADDRESS` and `TOKEN_CONTRACT_ADDRESS` to the new pair too, so
   the compose names no old address. Never edit `compose.base-testnet.yaml` for this: `rofl:set`
   regenerates its `environment:` block from the env files.
2. **Rotate the oracle's credentials** (a step of every fresh oracle deploy, on either network):
   - the database password: it is Terraform's (`random_password.sense_ai_oracle` in the
     Infrastructure repository's `environments/<env>/cloud_sql.tf`), for the oracle's own user
     `senseai_oracle` and the secret `SENSE_AI_ORACLE_SQL_PASSWORD`, which only the oracle uses
     (`sense-ai-core` has its own user `senseai` and secret `SENSE_AI_APP_SQL_PASSWORD`, §12).
     Rotate it through Terraform, which changes the user and adds the secret version together:
     where the environment is applied by hand, `terraform apply
     -replace=random_password.sense_ai_oracle`; where the pipeline applies it, a pull request that
     replaces that resource. Then, in the same window, push the new password to the oracle and
     restart it: steps 5 and 7 below (`rofl:set:sepolia-on-mainnet`, then the `rofl update`).
     No `sense-ai-core` deployment is touched. Never change the user's password by hand: the next
     `terraform apply` sets it back;
   - the model key, `GOOGLE_GENERATIVE_AI_API_KEY`: a new key from the provider, written above
     the delimiter in the env file, and the old key revoked once the oracle runs on the new one.

   New values go in only through the env file, Secret Manager and `rofl:set`, never on a command
   line.
3. **Trust root.** `oasis rofl trust-root --network mainnet --paratime sapphire` and set `height`
   and `hash` under `deployments.base-mainnet.trust_root` in `rofl.yaml` (the app runs on Sapphire
   mainnet, so A.1's testnet root is not this one).
4. **Image.** `bun run image:build:base-testnet`, then `bun run image:push:base-testnet`, which
   pins the digest in `compose.base-testnet.yaml` (A.3 to A.4b).
5. **`bun run rofl:set:sepolia-on-mainnet`. Not optional.** It pushes the secrets to the
   `base-mainnet` deployment, removes the ones the env files no longer list, and regenerates the
   compose. The oracle refuses to start on this network while a `PRIVATE_KEY` secret is set
   (`oracle/src/startupConfig.js`), so after it, check that `rofl.yaml` lists no `PRIVATE_KEY`
   secret under `base-mainnet` and that `compose.base-testnet.yaml` injects none; if either
   does, take `PRIVATE_KEY` out of the env files and run it again.
6. **Bundle.** `bun run rofl:build:sepolia-on-mainnet`. Re-check the trust root of step 3.
7. **Update.** `bun run oasis:unlock rofl update --deployment base-mainnet --account oasis_mainnet
   --gas-limit 200000` (or `bun run rofl:update:sepolia-on-mainnet`, which runs step 5 again
   first).
8. **Machine.** If the last machine's lease has lapsed, drop the `machines:` block under
   `base-mainnet` in `rofl.yaml` first. Then `bun run rofl:deploy:base-mainnet` (medium offer,
   `--term hour`). Read `oasis rofl machine show --deployment base-mainnet` for `net.oasis.error`
   and the paid-until time.
9. **Top up** before the lease lapses: `oasis rofl machine top-up` through the wrapper, with
   `--deployment base-mainnet --account oasis_mainnet` (never `-y`; the CLI's `--help` gives its
   term options).
10. **Boot and hand-over.** Read the `[OracleKeys]` start-up line for `signer=` and
    `encryptionKey=`, fund the signer with Base Sepolia ETH, then §1.2 step 6: grant the role,
    see the key published on the agent, send the first prompt (message id 0) and retire the
    deploy wallet. Commit the `rofl.yaml` write-back on a manifest branch. Then go on with §1.2
    steps 7 to 9a: ownership to the Safe (8a), then the subgraph synced, the functions and rules
    and the dApp build (step 9), and the token distributed (9a).


`compose.base-mainnet.yaml` is pinned and carries the mainnet pair: the launch's
`bun run release:base-mainnet` built, pushed and pinned version 1.0.0, and
`bun run rofl:set:base-mainnet` wrote the pair's addresses, so `bun run rofl:build:base-mainnet`
passes its preflight. Before the launch the file named its image by tag alone and held placeholder
addresses, and the preflight refused it on purpose: `ethers` accepts a non-address string as an ENS
name and defers resolution, so a bundle built from placeholders would boot healthy, accept prompts,
and fail every answer while the wallet paid gas. `compose.mainnet.yaml` (Sapphire) is still in
that state.

For a later release: change settings only in `oracle/.env.oracle.base-mainnet` (NOT
`compose.base-mainnet.yaml`: that file is regenerated), run `bun run release:base-mainnet`
(builds, pushes and pins the image), then `bun run rofl:set:base-mainnet`, then
`bun run rofl:build:base-mainnet`. A preflight failure names both the file and the command. In the
settings file, above the delimiter, `BASE_MAINNET_RPC` is a keyed provider that serves
`eth_getLogs`, and below the delimiter `EVENT_BATCH_SIZE` is no more than that provider's block
range for one log request (100 as deployed): the oracle reads every event with log requests, and
the public `https://mainnet.base.org` refuses them. The start-up catch-up reads from the stored
cursor to the settled head in requests of that size before any new prompt is answered, so a
smaller range makes a restart after downtime slower: at 100 blocks a request, each hour to catch up
(about 18,000 blocks at Base's 200 ms) is about 180 log requests, against 9 at 2,000. After `rofl:set:base-mainnet`, check that
`compose.base-mainnet.yaml` injects `BASE_MAINNET_RPC` as `${BASE_MAINNET_RPC:-}` and does not
write it as a plaintext value. The whole procedure, in order, is the next section.

### Base mainnet oracle, in order

The oracle's part of a Base mainnet launch, on the `base-mainnet` app, all from the repo root. The
pair is deployed and listed first (§1.2 steps 0 to 4). Every script here is a `*:base-mainnet`
one, which reads `oracle/.env.oracle.base-mainnet` and `compose.base-mainnet.yaml`; never a
`*:sepolia-on-mainnet` one, which pushes the Base Sepolia settings.

**Switching the `base-mainnet` app to the mainnet settings ends the Base Sepolia oracle served
from that app.** The app serves one set of settings at a time, and the Base Sepolia pair cannot
move to the `base-testnet` app (another app gives another signer and another key, above). Any
Base Sepolia run still owed is done before step 1.

Steps that rent, top up, update, deploy or restart a machine, spend funds or use the deploy
wallet are marked **only on the owner's word**.

1. **Close the Base Sepolia pair.** Close its prompts switch (chain 84532, its agent) with the
   switch script in `sense-ai-e2e` and wait until every prompt on it is answered, cancelled or
   refunded, as in "Moving prompts to a new agent and escrow" under Lessons learned. Gate: the
   script's `status` says closed, and that section's wait is over.
1a. **Database roles, only on the owner's word** (§12, "Roll-out on the production instance").
    On the production instance: step 0 and step 1 (the group role) before the Infrastructure
    change reaches the `prod` branch, the promotion (it creates the login `senseai_oracle` and the
    secret `SENSE_AI_ORACLE_SQL_PASSWORD`), step 2 (the shared grants), then step 3 or the fresh
    database block, whichever step 0 calls for, then step 4 (core's role leaves
    `cloudsqlsuperuser`). Two notes:
    - Cloud SQL creates the default user `postgres` with no password, so set one once before the
      first step that logs in as `postgres`:
      `gcloud sql users set-password postgres --instance=<instance> --prompt-for-password` (a
      hidden prompt; the Google page that step 4 names).
    - Where core is running on the instance, make step 4's change to core's role with core's log
      watched and the undo at hand.

    Gate: §12's proofs that need no running oracle hold (core's role is refused each statement and
    a connection to `oracle_agent`, administers neither of the oracle's roles and still does its own
    work; the oracle's login reads `market_news` and is refused `rate_limits`; and nobody but the
    group and the oracle's login owns or holds anything in `oracle_agent`).
2. **Cloud SQL.** `bun run rofl:init:cloud-sql:base-mainnet`, with `gcloud` signed in to the
   production project and no `ROFL_DEPLOYMENT` set. It mints the client certificate
   `rofl-oracle-base-mainnet` on the production instance, pushes it to the `base-mainnet`
   deployment and stamps `POSTGRES_HOST` above the delimiter of `oracle/.env.oracle.base-mainnet`,
   as A.2 does for testnet. Gate: it ends with no error. If it says the certificate already
   exists, it pushed nothing for it: follow the recovery note at the top of
   `scripts/rofl-init-cloud-sql.sh`.
3. **Rotate the credentials**: the database password through Terraform in the production
   environment and the model key `GOOGLE_GENERATIVE_AI_API_KEY`, as step 2 of "A fresh pair on the
   `base-mainnet` app" and the pre-flight list say. The new values reach this oracle with steps 7
   and 9.
4. **Settings**, in `oracle/.env.oracle.base-mainnet` only (never `compose.base-mainnet.yaml`,
   which `rofl:set` regenerates). This file is read before the shared `oracle/.env.oracle` and
   each key is taken once, so a key set here wins and a key left out here comes from the shared
   file.
   - Below the delimiter: `AI_AGENT_CONTRACT_ADDRESS`, `AI_AGENT_ESCROW_CONTRACT_ADDRESS` and
     `TOKEN_CONTRACT_ADDRESS` of the new pair.
   - Above the delimiter: `BASE_MAINNET_RPC`, a keyed provider that serves `eth_getLogs`. The
     public `https://mainnet.base.org` refuses them, and the oracle reads every event that way.
     The URL carries a key, so it is a secret, never a plaintext value.
   - Below the delimiter: `EVENT_BATCH_SIZE`, no more than that provider's block range for one
     log request (the committed mainnet compose carries 2000, the oracle's default).
   - Below the delimiter: `POSTGRES_USER=senseai_oracle`, written exactly (§12). Steps 7 and 8
     refuse any other value on this deployment.
   - `STORAGE_PROVIDER`, as the pre-flight list says.
   - No `PUBLIC_KEY` and no `PRIVATE_KEY` line: the oracle's keys come from the ROFL key service.
5. **Trust root.** `oasis rofl trust-root --network mainnet --paratime sapphire`, then `height`
   and `hash` under `deployments.base-mainnet.trust_root` in `rofl.yaml`.
6. **Image.** `bun run release:base-mainnet` (signed in to the registry, as A.4). It asks for a
   version, refuses uncommitted changes in what the image copies, builds and pushes the image and
   pins its digest in `compose.base-mainnet.yaml`. Gate: the compose's `image:` line names the
   image by digest. Commit the version bump and the pinned compose.
7. **`bun run rofl:set:base-mainnet`.** It pushes the secrets to the `base-mainnet` deployment,
   removes the ones the env files no longer list, and regenerates the compose. Gate:
   `compose.base-mainnet.yaml` injects `BASE_MAINNET_RPC` as `${BASE_MAINNET_RPC:-}` and no longer
   writes it as a plaintext value, its `EVENT_BATCH_SIZE` is the value of step 4, and `rofl.yaml`
   lists no `PRIVATE_KEY` secret under `base-mainnet`. Its output names
   `SENSE_AI_ORACLE_SQL_PASSWORD` as the secret behind `POSTGRES_PASSWORD`; if it prints a
   `ROLE CHANGE` line, the bundle of step 8 is what carries the new role.
8. **Bundle.** `bun run rofl:build:base-mainnet`. Gate: the preflight passes and a bundle is
   written; the trust root of step 5 is still in `rofl.yaml`; the storage check of the pre-flight
   list holds.
9. **Update, only on the owner's word.**
   `bun run oasis:unlock rofl update --deployment base-mainnet --account oasis_mainnet --gas-limit 200000`
   (or `bun run rofl:update:base-mainnet`, which runs step 7 again first). This step and the
   next move the app to the mainnet settings. Gate: `rofl.yaml` lists the four Postgres secrets
   under `base-mainnet` (`POSTGRES_CLIENT_CERT`, `POSTGRES_CLIENT_KEY`, `POSTGRES_PASSWORD`,
   `POSTGRES_SERVER_CA_CERT`). Commit `rofl.yaml` on a manifest branch.
10. **Machine, only on the owner's word.** First `oasis rofl push --deployment base-mainnet`
    until it prints the OCI reference (no passphrase, no funds; Lessons learned says what a slow
    link does to it). Then `bun run rofl:deploy:base-mainnet`. With
    `deployments.base-mainnet.machines.default.id` set it reuses that machine (gas only, no new
    rental); with no `machines:` block it rents a new one (medium offer, `--term hour`). Drop the
    block only when the last lease has lapsed. Gate:
    `oasis rofl machine show --deployment base-mainnet` reports `accepted`, no
    `net.oasis.error`, and the paid-until time. Commit the write-back. Top up (only on the owner's
    word) only once the machine is `accepted`, as step 9 of "A fresh pair on the `base-mainnet`
    app" says.
11. **Stream name.** Read the A record's address and the `oasis-rofl-verification=…` TXT value for
    `stream.senseai.tradable.app` from `machine show` under `Proxy`. The owner publishes both at
    the DNS host's shortest TTL; check that public resolvers answer with the new values and wait
    one more TTL (§5.1 and Lessons learned). Then restart the machine once, only on the owner's
    word:
    `bun run oasis:unlock rofl machine restart --deployment base-mainnet --account oasis_mainnet`.
    Gate:
    `https://stream.senseai.tradable.app/health` answers 200.
12. **Boot.** `bun run logs:base-mainnet` and read the §5 lines for chain 8453: the
    `[entrypoint]` line (§5.2), `[OracleKeys] mode=rofl app=… signer=… encryptionKey=…`,
    `[ProcessLock] Holding the lock for chain 8453 …`,
    `[Postgres] agent database oracle_agent as senseai_oracle; shared grants ok` (a `WARNING` in
    its place names a missing grant or a changed shared table: §12's proofs say what to do),
    `[Stream] Serving live reasoning on port 8787.` and
    `Oracle is running and listening for new events from block …`. Gate: the last
    `✓ Polled <from> to <to>` line is within about 50 blocks of the chain head. Note `signer=`
    and `encryptionKey=`.
13. **Fund the signer, only on the owner's word**, with Base ETH for answer gas. Gate: the
    balance shows on a block explorer.
14. **Hand-over, only on the owner's word** (it uses the deploy wallet): §1.2 step 6 with the
    mainnet commands. `DEPLOY_MAINNET_CONFIRMED=1 bun run authorize-oracle:base-mainnet grant`;
    the smoke from `oracle/` (`bun run smoke:base-mainnet`, with `SMOKE_RPC_URL` set as §6 says);
    `DEPLOY_MAINNET_CONFIRMED=1 bun run authorize-oracle:base-mainnet retire-deployer`; then empty
    `ORACLE_ADDRESS` and `ANSWER_TX_HASH` in `.env.base-mainnet`. Gate: the oracle logs
    `[OracleKey] Published the encryption key on …` once its address holds the role,
    `oracleEncryptionKey()` on the agent is the `encryptionKey=` of step 12, `isOracle(<signer>)`
    is true and `isOracle(<deploy wallet>)` is false.
15. **The rest of the pair.** §1.2 steps 7 to 9a: ownership to the Safe (8a) before the dApp
    build is published, and prompts kept closed on the new agent until the published site has
    been checked (step 9).
16. **`sense-ai-core`'s database password, only on the owner's word.** Rotated last, as §12's
    production roll-out says: until step 9 the oracle's ROFL secrets held it. Gate: core answers
    after its restart, and the oracle's `[Postgres]` line is unchanged at its next boot.

## Lessons learned — Base Sepolia full-stack verification

Everything below cost real time once. Each row is symptom → cause → what to do, so the
mainnet run can check for it up front instead of rediscovering it.

### ROFL deploy and boot

| Symptom | Cause | Do this |
|---|---|---|
| `rofl deploy` "succeeds", machine is `accepted`, but `oasis rofl show` lists **0 Replicas** and `oasis rofl machine logs` returns **404** for days | The ORC was larger than the offer allows. Stage2 qcow2 virtual size = `resources.storage.size` **+ 2048 MiB**, and it must be ≤ the offer's storage (medium = 10000 MiB). 9216 and 8192 MiB both overflowed; 7168 fits (9216 MiB image) | **Before every deploy** run `oasis rofl machine show --deployment <name>` and read `net.oasis.error` — `ORC exceeds instance storage resources` is the only place the failure surfaces. Check the image size locally: `unzip -p <bundle>.orc stage2.img \| head -c 512 \| python3 -c "import sys,struct;b=sys.stdin.buffer.read(512);print(struct.unpack('>Q',b[24:32])[0]/1048576)"` |
| `rofl deploy` fails on-chain with `accounts: insufficient balance` and burns the fee | No `--term` defaults to a **monthly** rental (1,000 ROSE on medium) | Always pass `--term hour` (the `rofl:deploy:*mainnet` scripts do). Check the balance in the **ParaTime "Amount" block**, not consensus Total/Available |
| `rofl deploy` is rejected because the machine cannot be found | Stale `machines.default.id` in `rofl.yaml` from an expired machine | Drop the `machines:` block for that deployment in the manifest PR, deploy, then commit the write-back |
| CLI prints `Error: instance not found` immediately after creating a machine | Cosmetic write-back failure; the machine exists | Ignore it; confirm with `machine show`, then commit the id by hand if the CLI did not |
| Monitoring for instances never fires | `oasis rofl show` reports **Replicas**, not `instances` | Watch the Replicas count, or `machine show` status |
| No `heartbeat` rows in `senseai.daily_activity` right after boot | The oracle's first beat fires after a **full** `ORACLE_HEARTBEAT_INTERVAL_MS` (15 min default); answers write kind `answer` separately | Wait one full interval before calling boot a failure |
| A sidecar in the TEE fails with HTTP **412** pulling its model at boot | The registry refused the pinned client for a re-published manifest; every newer image was >3 GiB compressed and could not fit the offer | Nothing the TEE needs may depend on a runtime download. Ollama was removed for this reason; intent routing and the last-resort tier call Gemini directly. Bake everything into the image or use a network API with a key |
| A testnet machine is needed for longer than an hour | `playground_short` machines live about 1 h. `rofl deploy --term hour --term-count 2` is accepted and priced at 10 TEST, but the machine still lives about 1 h: a longer paid term only gives a longer life on mainnet. The second term was not signed here, so whether its 5 TEST is charged and lost is not known; assume it is | Rent one hour on testnet and have every check ready before the deploy. Anything longer runs on an hourly mainnet `medium` machine, extended with `oasis rofl machine top-up` (see the `sepolia-on-mainnet` section) |
| A testnet machine stopped with `oasis rofl machine stop` never serves again after `machine restart`: `machine show` still says `accepted` with the same proxy URL and `Paid until`, the URL fails the TLS handshake and `machine logs` returns **404** (seen 2026-11-25, 18 min waited) | The stop command sent is a terminate: the rented machine is gone | Do not stop a testnet machine you still need. For a fresh machine remove the deployment's `machines:` block from `rofl.yaml` and deploy again |
| A one-off test needs a ROFL app of its own | `oasis rofl create` stakes 100 TEST (100 ROSE on mainnet) | The stake comes back in full on `oasis rofl remove` (measured 2026-11-25: 157.998 TEST before, 152.954 after one 5 TEST hour and gas). Reusing an existing app instead overwrites that app's enclave policy on chain, which then needs a `rofl update` to put back |
| A long-lived response through the ROFL proxy ends after about 30 s (`UND_ERR_SOCKET`, curl exit 18) | The proxy on the testnet provider closes every connection 30.3 to 30.5 s after it opens, with frames every 0.5 s or with none; the same server held 75 s locally (measured 2026-11-25; not yet measured on a mainnet machine) | The stream server must end each connection itself in under 30 s and the reader reconnect from its cursor: set `STREAM_MAX_CONN_MS` below 30000 wherever its default is higher (the settings list in section 5.1 gives the default of the code you deploy). The proxy speaks HTTP/1.1 and does not buffer or compress |
| The oracle logs `connect EACCES /run/rofl-appd.sock` at boot and no `[OracleKeys]` line; it never has a signer (seen 2026-12-06 on a mainnet medium machine) | The key service socket on the machine belongs to root, and the image's own user (`node`) is refused on it | Until the image's entrypoint dropped root itself, the Base Sepolia compose files ran the oracle as `user: "0:0"`. Now the entrypoint makes the socket reachable by `node` and drops to it; check the `[entrypoint]` line and then the `[OracleKeys]` line on the first boot ([§5.2](#52-the-containers-user-and-flags-what-only-a-boot-proves)) |
| The stream's custom name fails the TLS handshake although its DNS records are right | The proxy read the records at boot, when they were missing or wrong (section 5.1) | Restart the machine once both records resolve; do not keep retrying, each failure counts against the certificate authority's limit |
| The first prompt after the oracle role is granted takes minutes (252 s on 2026-12-06) | The oracle only starts answering once it holds the role, and it first scans from its start block in the provider's log range (10 blocks a request on the free tier: about 21,000 blocks took 4.5 minutes) | Expected. Give the first smoke a long timeout and time the oracle on a later prompt (49 to 70 s in the run that followed) |
| After a new machine and new DNS records, a restart still leaves the stream's custom name with no certificate (2026-12-08: about 8 h lost, no run that night) | Each new machine prints a new `oasis-rofl-verification` value. The proxy checks the TXT record only when the machine is set up (deploy or restart), for about a minute, through public resolvers (Google, Cloudflare, Quad9). The first boot, before the record was changed, made those resolvers keep the old value for the record's TTL (4 h then), and a restart inside that time read the old value again | Keep the A and TXT records at the DNS host's shortest TTL (300 s). After the deploy: read the new values from `machine show`, publish them, check the three resolvers answer with the new value, wait one more TTL, then restart once. On 2026-12-09 this gave stream health `200` 70 s after the restart |
| `oasis rofl machine top-up` sent straight after the deploy fails on chain with `invalid instance state` and still uses a nonce (2026-12-08) | The machine was created but the provider had not yet accepted it | Top up only after `machine show` reports the machine as `accepted` |
| Prompts sent right after the log line that ends the catch-up scan are answered late or time out (2026-12-09: 20 minutes) | The scan runs to the head read at boot. During a long scan the head moves on (about 300 blocks a minute on Base Sepolia), and the poll loop then covers those blocks in the provider's log range | Before a smoke or a run, compare the last `✓ Polled <from> to <to>` line with the chain head and wait until they are within about 50 blocks |
| `rofl deploy` or `rofl push` fails with `502 Bad Gateway` on the bundle upload about a minute in (2026-12-23: eight tries) | The registry ends an upload request after about 60 s. The 85 MiB bundle then needs about 1.5 MiB/s upstream; a weak Wi-Fi signal, a VPN and a phone hotspot each gave less. The deploy uploads before it signs, so nothing was spent | Push first with `oasis rofl push --deployment <name>` (no passphrase, no funds) and deploy only once it prints the OCI reference. On a slow link change the link, not the bundle (26 s beside the router with the VPN off): the bundle is the built file, never a rebuild, since its enclave ids are already on chain |
| The stream's custom name does not resolve to the new machine although the TXT record was changed | A new machine can land on another node, and then the A record's address changes too (2026-12-23) | After every new machine read both values under `Proxy` in `machine show` and publish both before the one restart |
| The first boot on testnet after days without a machine scans for hours before it answers | With a stored cursor the oracle resumes at the stored block + 1, however old: eight days on Base Sepolia is about 3.5 million blocks, about 12 h at the oracle's measured scan rate of 4,800 blocks a minute on the free tier (the chain itself makes about 300 a minute) | Testnet only, and only when nothing sent in the gap matters: before the oracle is started, or after it has been stopped, so that no oracle session is on its database, delete this pair's row as the oracle's own login (`senseai_oracle`, connected to `oracle_agent`): `DELETE FROM oracle_state.oracle_cursors WHERE chain_id = 84532 AND contract_address = '<agent address, lower case>';`. It must answer `DELETE 1`. The two columns are the table's primary key, so it cannot remove more than one row; `DELETE 0` means the address matched nothing and the cursor is still there: check the address and run it again. The address is the agent contract's (`EVMAIAgent`), in lower case as the oracle stores it, not the escrow's. The boot then scans the escrow's one-hour window (17,992 blocks in 3 min 45 s on 2026-12-23). A branch, rename or delete sent in the gap is then never processed, so never do this on mainnet, where the machine does not lapse |

### Admin operations and the Safe

| Symptom | Cause | Do this |
|---|---|---|
| Rehearsal script aborts `promptFee() is 1e18, expected 2e18` although the tx mined with the new value | The public RPC is load-balanced; the read-back hit a node behind the one that mined the tx | `scripts/admin-rehearsal.js` now reads at `receipt.blockNumber` with retries. Re-run the forward phase to resume: the snapshot in `rehearsal-state/` stays the baseline and records each step as sent (with its hash and nonce) and as done, a step recorded as sent is settled from its receipt when this node has one (its status and event); with no receipt it is forgotten and sent again only if its nonce is still unused and nothing is pending, and refused otherwise (it, or a replacement, may have landed), and a finished set-and-restore pair is never sent again. Run the dry run first: it takes the same path and says which steps it would send and which it would skip. For mainnet admin ops use a dedicated RPC endpoint, not the public one |
| Rehearsal refuses: `... was written by an earlier version of this script, for this pair, and its rehearsal was not confirmed` | A snapshot from before the snapshot had its own folder is in `cache/admin-rehearsal.<network>.json`, for this pair, and was never confirmed; it may be the only record of the values before that rehearsal | Move it to the path the message names (`rehearsal-state/admin-rehearsal.<network>.<agent>.json`) and run the confirm phase, which checks it against the chain and writes it back confirmed; a forward run then starts from the live state. If the confirm phase lists differences, that rehearsal was never returned: set each listed value back to the snapshot's value by hand (ownership through the Safe's own transactions), then run the confirm phase again. If that rehearsal was returned by hand, move the file aside instead. The script only reads `cache/`; it never writes, moves or deletes the file there. A file there that cannot be read, is not JSON or names no pair is refused the same way, since a cut-off write of this pair leaves exactly that: recover what you can of it, then move it aside. One for another pair, and a confirmed one, are reported as warnings and left where they are |
| Rehearsal refuses: `The live state shows what a rehearsal leaves behind ...` | There is no unconfirmed snapshot for this pair (or the last one was confirmed), and the chain shows a rehearsal value: the fee at the rehearsal fee, the Safe as treasury, an ownership offer open, a proxy the Safe owns, or the Safe holding the oracle role | Do not run again until each listed value is back to what it was before the rehearsal; with the snapshot lost, only you know those values. If the snapshot was moved aside by mistake, put it back in `rehearsal-state/` and re-run: a resume does not take its own values for leftovers |
| Rehearsal refuses: `... has N transaction(s) waiting to be mined` | The deploy wallet has a transaction the chain has not mined yet, possibly a rehearsal step | The message gives the latest and pending counts and names any set recorded done whose restore is not, with the call that restores it by hand: its rehearsal value is live meanwhile. Wait for the transaction to be mined, or replace it from this wallet at the nonce the message names (for example 0 value to itself at a higher fee), then run again. The confirm phase refuses the same way, and also while any step is recorded as sent |
| Rehearsal refuses: `[<step>] was sent as <hash>, which landed ..., but its receipt does not show the step` | A step is recorded as sent, its transaction succeeded, and its receipt does not carry the step's event with the expected values: the recorded hash is not the step's transaction, or something else changed the value in it | Running again meets the same record and refuses the same way. Look the transaction up on a block explorer. If the recorded hash is wrong, move the snapshot aside and keep it (it holds the values from before the rehearsal), return any rehearsal value still live to that value by hand, then run again. A resumed run checks only the event here, since the node may have pruned the state at the receipt's block |
| Rehearsal refuses: `... the Safe ... is not on its list` | The escrow's token moves only to or from addresses its owner has listed (a transfer passes when either end is), and the Safe is not listed. While the Safe is the treasury, every fee a user pays straight to the treasury would be refused: the branch and metadata (rename or delete) fees. What the escrow pays the treasury (an answered prompt's fee, and a cancellation's fee, which comes out of the escrowed amount) still moves while the escrow is listed | Have the token's owner list the Safe, or rehearse with a Safe that is listed, then run again. On a fresh run nothing was sent or written. On a resumed run the restore of every set already done was sent first and every other step held back; the message names each. A resume refuses another Safe, so to rehearse with another Safe after a resumed refusal, move the snapshot aside once those restores are done, if any were sent (keep it: it holds the values from before the rehearsal); a fresh run then starts from the live state. A resumed run whose treasury set has already landed is not stopped by this, and sends the treasury restore as usual |
| Rehearsal refuses: `The snapshot at ... watches the signer ... as the live oracle ...` (forward run) | On a live network, the unconfirmed snapshot a forward run would resume names the deploy wallet as the live oracle, which an earlier version allowed. Its rehearsal can never be confirmed. After the same checks as any run (a pending transaction is refused first), it sends the restore of every set already done, so no rehearsal value is left live, holds every other step, and refuses, naming what it sent and held (the dry run predicts the same). No new step is sent | Return any rehearsal value still live to the snapshot's baseline by hand (ownership through the Safe's own transactions) and keep the snapshot, then move it aside. A fresh forward run starts from the live state, refuses while a rehearsal value is left, and takes `REHEARSAL_ORACLE_ADDRESS` naming the address the oracle answers prompts from |
| Confirm phase fails on a value that was changed on purpose since the rehearsal (or a forward run then says `no ownership offer is open`) | The confirm phase took the ownership back and compared the chain with the snapshot; a value set deliberately afterwards will never match it | Move the snapshot aside and keep it (it holds the values from before the rehearsal). A later forward run starts from the live state |
| Confirm phase fails with `signerIsOracle` | On a live network the deploy wallet still holds the oracle role it was given at deployment, and after the handover only the new owner could remove it | The owner (the deploy wallet, before the handover) moves the role to the oracle's own address and then removes the deploy wallet's, in the order in §1.1 (grant and check the signer, see a prompt answered by it, and only then `agent.removeOracle(<deploy wallet>)`), then runs the confirm phase again. The script never sends either call. If the deploy wallet is the agent's `oracleEncryptionKeyPublisher` (a key was published from it by hand), the note and the refusal say so: removing its role withdraws that key (the agent deletes it when its publisher loses the role). While that key is there the oracle cannot publish its own (it pages "CRITICAL: Oracle Encryption Key Not Published" naming the deploy wallet), and a client that checks the agent's key before a paid send refuses to send while it differs; once the key is withdrawn the oracle publishes its own on its next check. Remove the role all the same; a snapshot that recorded the key then differs on it every time: move it aside and keep it. Never publish an encryption key from the deploy wallet |
| Safe Transaction Builder loads only a thin ERC1967 proxy ABI for a proxy | The **implementation** is Basescan-verified but **not on Sourcify**; the builder only detects implementations through Sourcify | Verify every implementation on Sourcify (exact match) before the real ownership transfer. Fallback: toggle Custom data and paste the raw calldata. Ownership moves in two steps, so what the Safe sends to take ownership is `acceptOwnership()`: selector `0x79ba5097`, no arguments. (The current owner's offer is `transferOwnership(address)`, selector `0xf2fde38b` + 32-byte padded address; the Safe sends that only to offer ownership on, as the rehearsal does to hand it back) |
| Builder does not offer "Use the Implementation ABI?" after pasting an address | The address field validates on blur and the ABI box keeps the previous contract's ABI | Click out of the field; if the ABI box still holds the old ABI, clear it and re-paste the address |
| Builder asks for address-book permission | It is the Safe Apps permission model | Reject. Accepting is harmless and revocable under Settings → Safe Apps |
| Review screen shows `delegate call` to `MultiSendCallOnly` | That is how a Transaction Builder batch is executed | Expected. Simulate (Tenderly) first; only then Send Batch → Execute |
| Basescan API returns `NOTOK` / deprecated | Etherscan V1 endpoints are gone | Use `https://api.etherscan.io/v2/api?chainid=<id>&…` with the Etherscan API key from the root `.env` |

### What the admin rehearsal covers, and what it does not

- It runs against the live pair. Between each set and its restore, users see the rehearsal's values: the prompt fee is the rehearsal fee, and the Safe is the treasury the escrow pays fees to. A run stopped halfway leaves them in place until it is resumed. Run it at a quiet time, and resume a stopped run promptly.
- The Safe's part is to accept ownership of both proxies and offer it back. The fee, treasury and oracle changes are sent from the deploy wallet. The rehearsal does not have the Safe send any other owner call, and it rehearses no upgrade: a passing rehearsal shows the Safe can take and return ownership, not that it can do those. Try them from the Safe separately before relying on it for them.
- On a live network it reports whether the deploy wallet still holds the oracle role, and the confirm phase does not pass while it does. Removing it is the owner's call, made before the handover and only after the oracle's own address holds the role (§1.1). When the deploy wallet also published the encryption key, the note says that removing its role withdraws that key, that the oracle publishes its own once it is withdrawn, and that the role is still removed (see the `signerIsOracle` row above).

### Moving prompts to a new agent and escrow: close the old pair first

One oracle answers one pair. Before the oracle is pointed at a new agent and escrow, the owner
closes new paid actions on the old pair with the dApp's prompts switch and lets the prompts
already sent settle; otherwise a prompt sent to the old pair after the oracle has moved is paid
and waits for its one-hour refund.

- **On mainnet, do not replace the pair until history carry-over exists.** A user's
  conversations belong to the agent they were sent to: the dApp keeps one local store per agent
  and reads one agent's history, so a build pointed at a new pair shows every returning user an
  empty history. The old conversations stay on chain and in storage, but no build shows them
  until the dApp can carry a wallet's history over from an earlier agent, and that does not
  exist yet. Until it does, change a deployed mainnet pair only by upgrading it in place (agent
  before escrow). Replacing the pair on a test network is fine.
- The switch is a document every open copy of the dApp listens to, per network and agent
  (`sense-ai-dapp/docs/decisions/0008-remote-prompts-switch.md`). Closing it stops new prompts,
  plans, branches and renames in every open tab without a deploy; cancelling, refunds and
  revoking a plan are never stopped by it.
- Order: a dApp build that hears the switch is live first; then close the old pair; then wait
  until every prompt on it is answered, cancelled or refunded (a prompt can be refunded once it
  is an hour old); only then move the oracle. The oracle keeps answering the old pair until
  then.
- A copy of the dApp built before the switch was added never hears it and can still send a
  prompt to the old pair after it is closed. The wait is for those prompts: skipping it leaves
  them paid with no oracle to answer. A prompt that still arrives after the oracle has moved can
  be refunded by anyone once it is an hour old (`processRefund` on the escrow pays the user who
  sent it), and the operator's procedure has a step for that.
- The owner writes the switch with the operator script in the harness repository, which also
  holds the step-by-step procedure.
- Once every prompt on the old pair is settled and the oracle has moved, remove the oracle role
  from every address that holds it on the old agent: the owner (the Safe, after the handover)
  calls `removeOracle(<address>)` on the old agent for each, read from its `RoleGranted` and
  `RoleRevoked` events as in §1.2 step 6, and checks `isOracle(<address>)` is false for each
  afterwards. Users' approvals to the old escrow and their spending limits on it stay in place
  when a pair is retired, and an oracle of the old agent can still charge a user's limit through
  that escrow (`initiateAgentJob` is oracle-only); with no oracle left on the old agent nothing
  can. Refunds of the old pair's prompts need no oracle (`processRefund`), so they still work.
- Tell users that their approval and limit on the old pair stay until they remove them. The
  dApp's revoke acts only on the pair its build points at, so a build for the new pair cannot
  remove them; a user removes them from a build that still points at the old pair, or from a
  block explorer: `cancelSpendingLimit()` on the old escrow (refused while the user still has a
  prompt pending there), then `approve(<old escrow>, 0)` on the token.

### Pausing the fee token on mainnet: close the prompts switch first

Before the fee token's owner pauses the token on mainnet, the owner closes the prompts switch for
the network and agent (the same switch as above). Reopen it only after the token is resumed.

Why: while the token is paused it refuses every transfer, so the escrow cannot pay out the fee an
answer settles, and the oracle's answer transaction is refused. The oracle has already asked the
model and written the answer to storage by then; it treats the refusal as an error that will not pass on a retry, drops the event
and does not answer it, so that model and storage spend is wasted. A dropped prompt is not tried
again after the resume; it can be refunded once it is an hour old. Cancelling and refunds are
refused by the paused token too, until it is resumed. Closing the switch first stops new paid
prompts reaching the oracle while it cannot settle them.

What the operator sees while the token is paused: one `CRITICAL: Oracle Fatal Error` alert, and
one Sentry event, for each prompt or regeneration the oracle drops this way, with the event's name
and block and the token's refusal. Branches, renames and deletes pay their fee when they are
requested, which the paused token refuses, so none arrives to be dropped.

What users see: with the switch closed, the dApp's notice says new prompts are closed and its paid
actions are switched off in every open tab. The dApp also reads the token itself, every five
minutes, and once it finds the token paused it shows a notice of its own: cancelling and refunds
are refused until the token is resumed, and the payment stays in the escrow. Until that read, the
switch's notice still says cancelling and refunds work, which stops being true the moment the token
is paused; so the window is at most five minutes after the pause. A prompt sent just before the
switch closed and dropped while the token was paused is not answered; its user can claim the
refund once the token is resumed and the prompt is an hour old.

Order: close the switch; let the prompts already sent be answered, which takes a few seconds each;
pause the token; do the work that needed the pause; resume the token; reopen the switch. Reopened
while the token is still paused, the switch would only let users send prompts whose payment the
token refuses (nothing is taken, nothing is sent).

### Mainnet pre-flight additions (do before the first mainnet `rofl deploy`)

- [ ] **The wallet provider's client id is restricted to the app's domains.** In the thirdweb dashboard, the client id the mainnet build uses lists only the mainnet site (and no wildcard). An in-app wallet signs the session message with no prompt, so this restriction is what keeps that signature, which is the key to the user's history, to the app's own pages. Check it again whenever a domain is added.
- [ ] **App Check is set up on the production Firebase project.** The answer-rating callable refuses a request with no valid App Check token, so before the mainnet build is published: the dApp's web app is registered for App Check on the production project with a reCAPTCHA Enterprise key, that key lists the mainnet site's domain, and the mainnet build sets `VITE_RECAPTCHA_SITE_KEY` to it (left blank, the build only warns and App Check is off, and every rating is refused). If App Check is enforced for Firestore on that project, the prompts switch read needs the same token: open the published site once and confirm that a rating saves and that the switch document is read.
- [ ] **Storage mode is chosen on purpose.** `STORAGE_PROVIDER=autonomys-only` in the mainnet env file (below the delimiter) for a deployment that writes and reads Autonomys alone; left unset, the oracle also uses Irys and needs a funded `IRYS_PAYMENT_PRIVATE_KEY`. The start-up line says which mode is in force.
- [ ] **Order of the first deploy:** contracts, the oracle (its key published on the agent), ownership to the Safe (§1.2 step 8a), the subgraph synced to the head, the Firebase functions and rules (from one named commit of the `Tradable` repository's `dev` branch, `--project prod`, the SenseAI callable and the rules only, after comparing the rules released on production with that commit's file as §1.2 says; read the deployed rules back before publishing a build), then the dApp build (§1.2 step 9).
- [ ] **Credentials rotated before the launch**, each new value put in only through its env file or secret store and the sync script, never on a command line: the four X API values of the social agent (`sense-ai-core`: `TWITTER_API_KEY`, `TWITTER_API_SECRET_KEY`, `TWITTER_ACCESS_TOKEN`, `TWITTER_ACCESS_TOKEN_SECRET`) and the operator's ClickUp token (`CLICKUP_API_TOKEN`). The mainnet oracle's model key is rotated the same way (a new key in its env file, then the sync script). Its database password is Terraform's and its own (user `senseai_oracle`, secret `SENSE_AI_ORACLE_SQL_PASSWORD`, §12): rotate it through Terraform in the production environment (a pull request that replaces `random_password.sense_ai_oracle`, applied by the pipeline), never by hand on the user, then in the same window run `rofl:set` and `rofl update` and restart the oracle, as in step 2 of "A fresh pair on the `base-mainnet` app". `sense-ai-core`'s password (`random_password.sense_ai_app`) is rotated the same way for its own deployments.
- [ ] **Refresh the Sapphire-mainnet trust root** (mainnet counterpart of A.1; read-only, no passphrase):
  `oasis rofl trust-root --network mainnet --paratime sapphire` → set `height` + `hash` under
  `deployments.base-mainnet.trust_root` in `rofl.yaml`. Re-verify it after `rofl:build:base-mainnet`
  (the build can rewrite it) and commit `rofl.yaml`.
- [ ] `resources.storage.size` + 2048 ≤ chosen offer storage, with ≥ 1 GiB headroom; confirm the qcow2 size from the built bundle.
- [ ] `--term hour` on the deploy command; ROSE balance read from the ParaTime block covers rental + registration deposit.
- [ ] No stale `machines:` id for the target deployment.
- [ ] Agent **and** escrow implementations verified on Sourcify as well as Basescan.
- [ ] Dedicated RPC endpoint configured for the admin script; rehearse forward + confirm phases against the mainnet Safe with dust values first.
- [ ] **The oracle's RPC serves logs.** In `oracle/.env.oracle.base-mainnet`, above the delimiter, `BASE_MAINNET_RPC` is a keyed provider that serves `eth_getLogs`, and below the delimiter `EVENT_BATCH_SIZE` is no more than that provider's block range for one log request. The public `https://mainnet.base.org` refuses `eth_getLogs`. After `rofl:set:base-mainnet`, `compose.base-mainnet.yaml` injects `BASE_MAINNET_RPC` as `${BASE_MAINNET_RPC:-}` and does not write it as a plaintext value ("Base mainnet oracle, in order", steps 4 and 7).
- [ ] **Prompts stay closed until the site is checked:** the new agent's prompts switch is closed before the mainnet build is published and opened only after the stack check passes (§1.2 step 9).
- [ ] **Sentry's alerts reach a person, by email.** See [Sentry alerts](#sentry-alerts) below: the seven mainnet alerts are on, the team they notify has no Slack channel linked, and a test notification has arrived as an email.
- [ ] `rehearsal-state/` holds the only record of a rehearsal's baseline until the confirm phase passes. It is git-ignored, so `git clean -fdX` and `git clean -fdx` both remove it (without `-d`, neither touches the folder): do not run either in this checkout while a rehearsal is unconfirmed, and copy the snapshot somewhere safe before any cleanup.
- [ ] Treat `rehearsal-state/` as you treat the script: the next run restores whatever baseline the file holds, as owner, without asking. The script keeps it to the running user (folder 0700, file 0600); do not edit it by hand, and never take one from someone else. Run one rehearsal at a time, from one machine.
- [ ] Before the ownership handover, the oracle role is moved to the oracle's own address and the deploy wallet's removed, in the order in §1.1 (never the removal first).
- [ ] Safe threshold and signer set confirmed; Tenderly simulation green before any batch is sent.
- [ ] Wait one heartbeat interval before judging boot; read `machine show` → `net.oasis.error` before reading logs.
- [ ] **The drop from root is proven on a Base Sepolia machine before the mainnet deploy.** The key service socket refused the image's own user on the machine image of 2026-12-06 (boot lessons above). The image's entrypoint now makes the socket reachable and drops to that user, and the compose files are hardened; a Base Sepolia boot of the same image must have shown every check in [§5.2](#52-the-containers-user-and-flags-what-only-a-boot-proves) (the `[entrypoint]` line with the expected bounding set and no_new_privs, `[OracleKeys]`, no `EROFS` through an answered prompt). If it needed the root fallback, `compose.base-mainnet.yaml` takes the same lines, with the same reason. The mainnet first boot's log must show the same.
- [ ] Payload mirror: the production `<bucket>` applied via Cloud Build on promotion to `prod`; writer key minted and pasted single-line (§9); `payloadMirror.failed` stays 0 across the first heartbeat after the first answered prompt.

### Sentry alerts

As set up on 2026-12-28. These are Sentry's own alerts; the Slack and e-mail alerts the oracle sends
itself do not pass through Sentry. Seven alerts cover mainnet, each limited to its project's mainnet
environment, so localnet and testnet events raise none of them:

| Project | Environment | What the alert watches |
|---|---|---|
| dApp | `mainnet` | A new issue, or a resolved one that comes back |
| dApp | `mainnet` | Repeated reports from the checks around paid actions: the fee token, the oracle key, the prompts switch, and a paid send whose receipt or local save failed |
| dApp | `mainnet` | Repeated reports from the live reasoning view |
| Oracle | `base-mainnet` | A new issue, or a resolved one that comes back |
| Oracle | `base-mainnet` | Every event that means answers may have stopped: a submission not mined, the encryption key not published, the process lock, or storage refusing the API key (401) |
| Oracle | `base-mainnet` | A burst of errors in a short time |
| Core | `production` | A new issue, or a resolved one that comes back |

- **Email only.** The Sentry organisation is on the free plan, where the Slack integration is
  disabled. Every alert's action is an email to the team. An alert whose only action is Slack
  reaches nobody.
- **The team must have no Slack channel linked.** While one is linked (in the team's notification
  settings), Sentry routes the team's notifications to Slack and sends no email. Measured: test
  notifications sent with the link in place did not arrive; after it was removed they did, the
  first some minutes later, so wait before reading a missing email as a failure. Selecting an
  address under the member's own email routing for the project, done first, had not been enough.
- **Testing the path.** "Send test notification" on an alert creates a real issue, of category
  `test_notification`, which a normal issue search does not list. Resolve it afterwards by its
  short id.
- **Not proven yet:** the email was tested on one alert, the dApp's new-issue one. No mainnet event
  has raised any of the seven, so the first real one also proves its filter.

## Footguns
- Trust root ~1 yr stale — refresh (A.1) or it light-block loops.
- Cert name `rofl-oracle-base-testnet` — never reuse the social `rofl-<env>` on the shared instance.
- Commit `rofl.yaml` + ALL compose files (`compose.yaml` and the per-env ones). Only the `.orc` is gitignored. `rofl:build:<env>` now runs `scripts/rofl-preflight.sh` first, so a compose carrying placeholder or quoted values, or naming an image without its digest, cannot be bundled.
- An image is bundled by digest only. After every push the compose file's `image:` line changes (`image:push:<env>` pins it; `bun run image:pin:<env>` re-pins); commit it. A `rofl:build` without a new push bundles the digest already in the file, whatever the tag points at now.
- ROFL deploy = `build → update → deploy`. A `machine restart` does not ship a change; it is the step that makes the proxy read the stream's DNS records (§5.1). **Never `oasis rofl machine release`.**
- The oracle's own address (made by the ROFL key service, printed at start-up as `signer=`; not the deploy wallet) needs Base Sepolia ETH for **every answer** — if it runs dry, prompts submit but never get answered (smoke times out → exit 1).
- The oracle's own address must hold the oracle role on the agent: removing the deploy wallet's role before granting the signer's leaves prompts paid and unanswered until the signer is granted it. Follow §1.1.
- Moving the oracle to a new agent and escrow before the old pair has drained leaves prompts paid and unanswered until their one-hour refund: close the old pair with the prompts switch and wait first (see "Moving prompts to a new agent and escrow").
- Testnet TEE lives ~1 h (`playground_short`) — run the smoke promptly after boot.
- Storage math: qcow2 = `storage.size` + 2048 MiB ≤ offer storage, or the app never registers a replica and `machine logs` 404s. Read `machine show` → `net.oasis.error` first.
- `rofl deploy` without `--term hour` rents monthly.
- Nothing in the TEE may depend on a runtime download (the Ollama model pull broke the whole bundle).
- Public load-balanced RPCs serve stale reads; verify at the receipt block (the fresh deploy's
  read-back and the admin rehearsal do).
- A hand-over leaves `ORACLE_ADDRESS` and `ANSWER_TX_HASH` in the network's `ENV_FILE`; empty
  both afterwards. The next fresh deploy on a live network refuses a set `ORACLE_ADDRESS`.
- `DRY_RUN` and the mainnet confirmations are typed before the command, never written in an env
  file: a line for one there that contradicts what was typed stops the script.
- Sourcify-verify implementations or the Safe builder cannot decode proxy calls.

---
name: threat-model
description: Defensive threat model of a feature, service or whole app - data map, trust boundaries, compromise scenarios, scored risks with mitigations. Use before building anything that touches auth, payments, tenant data, uploads, webhooks or AI agents, or when asked "how exposed are we" or "what if X got hacked". Not for scanning code (security-auditor agent) or a live incident (incident skill).
---

# Threat Model Skill

Model the system, never touch it. This skill reads code and config. It does not scan, exploit or change anything.

## Steps

### 1. Scope
- Name the target (one feature, one service, or the whole app) and what is out of scope.
- Build the inventory from the repo and config: routes, tables, storage buckets, queues, third-party services, scheduled jobs, AI agents and their tools.
- Never invent an inventory. What you could not inspect is listed as "not inspected".
- A large scope (a whole app) is split by area (login, payments, tenant data, uploads, AI and MCP, delivery and secrets); each area is modelled on its own and merged in step 6.

### 1b. Live state (read-only)
The code shows what is possible; the running system shows what is true. Read, never change:
- Feature flags and launch switches: test or trial modes, auto-approvals, kill-switches and their current values.
- Accounts, service identities and agent accounts: what each may do, whether passwords or tokens expire, how many tools or scopes an AI account holds.
- Counts only, never rows of personal data: users, tenants, subscriptions, seed or test accounts, published content.
- Database access rules and grants as they are in the live schema, not as the migrations say.
- Settings outside the repo when reachable: hosting, DNS and access rules, CI and deploy settings.
Always check this list: switches and flags, counts, grants and access rules, unique indexes, service accounts (role, expiry, number of tools or scopes).
No live access? Ask for a read-only snapshot, or put it under "not inspected". Never guess a value. For each risk later, choose exactly one label: **today**, **after launch**, or **when switch X is on**. Live values that look like test or manual work (an account or subscription without an end date) are explained or listed as a risk.

### 1c. Recorded decisions
Read the project's CLAUDE.md, decision logs and plans first. A weakness the owner decided on purpose (for example pushing straight to main) is listed under "Decisions" with a review date, not as a risk. Cite the source of every decision (file, commit or message). No source: write "source not found"; never infer a date or a decider. A decision without an end date is both a decision and a risk: "not switched off yet" (a test mode that never ends). A known gap that nobody decided on is a risk, not a decision. Ask only when a decision is unclear.

### 2. Data map
Classify every place that holds data:

| Class | Examples |
|-------|----------|
| Credentials | API keys, tokens, service-role keys, signing keys |
| Customer data | Personal details, financial or health data, tenant content |
| Internal | Logs, config, business data that is not public |
| Public | Marketing content, published docs |

An asset without a class is **unclassified**, not safe. List unclassified assets explicitly.

### 3. Trust boundaries and entry points
- Where does untrusted input enter? Public routes, webhooks, file uploads, imports, emails, URL parameters.
- Where does one tenant end and the next begin? Name the column and the policy that enforce it.
- Where does text written by someone else reach an AI agent? That is an entry point too: the agent holds the user's permissions, and injected text borrows them. Rank these by what the agent can do, not by how harmless the text looks.
- Which service holds credentials for which other service?

### 3b. Lifecycle
For each entity that matters (account, subscription, tenant, payment, file) walk through: create, change, cancel, refund or block, delete. For each moment: what happens to money, access, data and third parties (payment provider, mail service, backups)? For a tenant (school, organisation) also walk cancel and block: which routes still let its members in after that? A forgotten step here (a deleted account that keeps its subscription, a cancelled school that keeps access) is a risk even when no attacker is involved.

### 4. Compromise scenarios
For each important asset, assume it is compromised and answer:
- What data is exposed, of which class?
- Which credentials does it hold, and what do those unlock next (one hop further)?
- How would we notice? Name the log or alert, or state "nothing would notice".
- What is the first response step?

Use STRIDE as a checklist so no category is skipped: spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege. Per letter give a risk number, or "none found, searched in ...".

### 5. Score
`score = likelihood (1-5) x impact (1-5)`: Low 1-4, Medium 5-9, High 10-14, Critical 15-25.

- Impact follows the data class and the reach: credentials to many systems or customer data at scale is 5; one data-bearing system is 4; internal data is 3; public data with no next hop is 1.
- Likelihood follows exposure: public URL, missing auth, unpatched dependency, shared or long-lived credentials.
- Name **who can do it**: anonymous visitor, ordinary user, tenant admin, support or staff, an AI agent reading hostile text, a compromised dependency or service. Likelihood 4-5 needs a realistic path for someone without special access.
- **Critical** (15+) only when such an actor can reach it without a chain of unlikely preconditions. If it needs a stolen admin credential, a second bug or an insider, cap it at High and say what the chain is.
- Money and availability: score the damage, not the attacker. Impact 5 is loss or misdirection of funds at scale, or the whole service down for a day or more; 3 is a bounded loss or an hour of downtime; 1 is a nuisance.
- Bounded money loss stays at impact 3, also when personal data is involved (score that separately). A score that rests on an assumption (which tools an account holds, which rows exist, whether two systems are linked) goes one step lower, and the likelihood of an unchecked link is at most 3, until it has been read.
- One risk per root cause. If the same cause shows in several places, list it once and put the places under it.

### 6. Mitigations and merge
For each High and Critical risk: one concrete mitigation, the file or setting it belongs in, an effort guess (under an hour, a day, several days), and whether it blocks the attack or only detects it. Accepting a risk is allowed, but it is the user's decision and it is written down with a review date.

Merge the area results into one list: remove duplicates by root cause, keep the highest honest score, and write out the top 10 in full, or all High and Critical when there are more. Medium and Low items are counted and listed in one line each, not worked out.

## Output

```
Threat model: [target]            Date: YYYY-MM-DD
Not inspected: [list or none]
Live state read: [what was read from the running system, or "none"]

Data map: [asset | class | where]
Entry points: [entry | trust level | what it can reach]
Risks (highest first, top 10 in full):
  R1 [title] | who can do it | likelihood x impact = score | today / after launch / when switch X is on | scenario in one sentence | evidence (max 3 lines): file:line / read in live system / hypothesis | mitigation + effort | blocks or detects
Other risks: [one line each]
Checked and fine: [max 8 lines, each with file:line or the setting that was read]
Decisions (accepted on purpose): [item | decided by and when | review date]
Unclassified assets: [list or none]
```

Save it where the project's CLAUDE.md keeps security documents. If it defines no place, present it in chat and ask.

## Hard Rules
- Read-only. No scans, no exploits, no changes.
- Refer to credentials by variable name only. Never write a secret value into the model.
- Every likelihood and impact score names the evidence behind it, tagged as checked in code, read in the live system, or hypothesis. A hypothesis is never scored Critical.
- A finding that needs a code change goes to the **plan** or **hotfix** skill. Do not fix it here.

import {
  ACT_APPROVED,
  ACT_REJECTED,
  actOfText,
  type ActRule,
  APPROVALS_CONTEXT,
  GATE_LOCKED,
  GATE_UNLOCKED,
  rulesTighten,
  RULE_SET,
} from "iterate/acts";
import {
  type HeldAct,
  isSecretRule,
  type ProposedRule,
  type ProposedSecretRule,
} from "./acts-gate.ts";
import { summaryOf } from "./acts-gate.ts";
import { type ApprovalRule, isTightening } from "./approval.ts";
import { escaped } from "./callback-page.ts";

export const ACT_RULES_PATH = "/secrets/approvals/act-rules";
export const PROPOSALS_PATH = "/secrets/approvals/proposals";

type Gate = {
  locked: boolean;
  rules: ActRule[];
  proposed: ProposedRule[];
  held: (HeldAct & { waited: boolean })[];
};

const ruleInWords = ({ to, notTo, exceptConfig }: ActRule) =>
  (notTo
    ? `A mail to anyone but ${notTo.join(", ")}`
    : to
      ? `A mail to ${to.join(", ")}`
      : "Every mail") +
  (exceptConfig ? ", unless this mind's published config or an app that it loads sends it" : "");

export function secretRuleInWords({
  secret,
  methods,
  hosts,
  jsonStrings,
  freePaths,
}: ProposedSecretRule) {
  const which = `A request with ${secret} waits when it is ${methods.join(" or ")} to ${hosts.join(" or ")}`;
  const body = jsonStrings?.length
    ? ` and its JSON body holds ${jsonStrings.join(" or ")} (a body that is no JSON waits too)`
    : "";
  const free = [
    jsonStrings?.length ? "a request whose JSON body holds none of them" : "",
    ...(freePaths || []).map((path) =>
      path.endsWith("/")
        ? `a request to a path under ${path}, whatever its body`
        : `a request to the path ${path} alone, whatever its body`,
    ),
    "every other method and host",
  ].filter(Boolean);
  return `${which}${body}. What stays free: ${free.join("; ")}.`;
}

export function heldActs(gate: Gate): string {
  const held = gate.held.toSorted((a, b) => b.at - a.at);
  if (!held.length) return "";
  const groups = held
    .map((row) => {
      const act = actOfText(row.text);
      const caller =
        row.state === "approved"
          ? " Approved: it is being sent now. If it stays here, it is sent when it is asked for again."
          : row.waited
            ? " Whoever asked waits for your answer now."
            : " Whoever asked stopped waiting. If you approve, it is sent then, and they get the result.";
      return `<fieldset id="act-${escaped(row.digest)}">
<legend><label><input type="checkbox" data-pick="${escaped(row.digest)}" disabled> ${escaped(act ? summaryOf(act) : "An act this page cannot read")}</label></legend>
<dl class="facts" data-parts></dl>
<p class="muted">Waiting since ${new Date(row.at).toISOString().slice(0, 16).replace("T", " ")} UTC.${caller}${row.from ? ` It says it came from ${escaped(row.from)}: a claim, not checked.` : ""}</p>
<details><summary>The exact text you sign for</summary><pre data-text></pre></details>
<p class="muted" data-check>Checking…</p></fieldset>`;
    })
    .join("");
  return `<section data-acts><h2>Mail</h2>${groups}<p class="actions"><button type="button" data-approve>Approve with passkey</button> <button type="button" class="link" data-reject>Reject with passkey</button></p></section>`;
}

export function proposedRules(
  gate: Gate,
  ruleNowOf: (secret: string) => ApprovalRule | null | undefined = () => null,
): string {
  if (!gate.proposed.length) return "";
  const rows = gate.proposed
    .map(({ id, rule, from, at }) => {
      const when = `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
      const { replaces, holdsLess } = isSecretRule(rule)
        ? whatASecretRuleReplaces(rule, ruleNowOf(rule.secret))
        : whatAnActRuleReplaces(rule, gate.rules);
      return `<fieldset id="proposal-${escaped(id)}" data-proposal="${escaped(id)}">
<legend><label><input type="checkbox" data-pick="${escaped(id)}"> ${escaped(isSecretRule(rule) ? secretRuleInWords(rule) : ruleInWords(rule))}</label></legend>
${replaces ? `<p data-replaces>${escaped(replaces)}</p>` : ""}
${holdsLess ? `<p data-holds-less><strong>After this, less waits than now.</strong> Read both rules before you approve.</p>` : ""}
<p class="muted">A proposed rule, asked for ${from ? `from ${escaped(from)} ` : ""}at ${when}. It holds nothing until you approve it.</p>
<details open><summary>The exact rule you sign for</summary><pre>${escaped(JSON.stringify(rule, null, 1))}</pre></details></fieldset>`;
    })
    .join("");
  return `<section data-proposals id="proposed"><h2>Proposed rules</h2>${rows}<p class="actions"><button type="button" data-approve>Approve with passkey</button> <button type="button" class="link" data-reject>Reject</button></p></section>`;
}

function whatASecretRuleReplaces(
  rule: ProposedSecretRule,
  now: ApprovalRule | null | undefined,
) {
  return now
    ? {
        replaces: `It takes the place of the rule that ${rule.secret} has now: ${secretRuleInWords({ ...now, secret: rule.secret })}`,
        holdsLess: !isTightening(now, rule),
      }
    : { replaces: `${rule.secret} has no rule now.`, holdsLess: false };
}
function whatAnActRuleReplaces(rule: ActRule, rules: ActRule[]) {
  const [now] = rules;
  return {
    replaces: now ? `It takes the place of the rule that mail has now: ${ruleInWords(now)}.` : "",
    holdsLess: !rulesTighten(rules, [rule]),
  };
}

export function actRules(gate: Gate): string {
  const rules = gate.rules
    .map(
      (rule, index) =>
        `<li>${escaped(ruleInWords(rule))} <button type="button" class="link" data-drop-act-rule="${index}">Remove</button></li>`,
    )
    .join("");
  return `<h2>The rule for mail</h2>
${lock(gate.locked)}
<p>Mail that matches the rule waits on this page until a member approves it with a passkey. All other mail goes at once. A mail waits a day, and is sent when you approve it.</p>
${rules ? `<ul>${rules}</ul>` : `<p><strong>No rule:</strong> every mail goes without approval.</p>`}
<p class="muted">The rule holds mail whatever sends it. A rule that leaves the published config free trusts this mind's Worker to say what the config sent. A rule holds nothing if the mind's own Worker was changed to skip it, which the owner of a home lab can do.</p>
<form class="stack" data-act-rule>
<h3>${rules ? "Another rule in its place" : "A rule"}</h3>
<label>Mail to these recipients (empty for all mail) <input name="to" placeholder="*@example.com, jo@example.org" size="44"></label>
<label>Or mail to anyone but these recipients <input name="notTo" placeholder="*@example.com" size="44"></label>
<label><input type="checkbox" name="exceptConfig"> Not what this mind's published config or an app that it loads sends</label>
<p class="actions"><button type="submit">Set the rule</button></p></form>`;
}

function lock(locked: boolean): string {
  const state = locked
    ? `<p><strong>The rule is locked.</strong> This mind's agents and code can only propose a rule. A change that lets more through takes a passkey.</p><button type="button" class="outline" data-opens="lock-dialog">Unlock the rule</button>`
    : `<p><strong>The rule is open.</strong> Any member, and this mind's agents and code, can set, change and remove it with no passkey.</p><button type="button" data-opens="lock-dialog">Lock the rule</button>`;
  const means = locked
    ? [
        "Any member, and this mind's agents and code, can then set, change and remove the rule with no passkey.",
        "So an agent can remove the rule that holds its own mail.",
        "You can lock the rule again at any time.",
      ]
    : [
        "This mind's agents and code can no longer set, change or remove the rule. They can only propose a rule, and a member approves it here.",
        "A member can still make the rule stricter with no passkey. A change that lets more through takes a passkey.",
        "To unlock, a member presses Unlock here and signs with a passkey.",
      ];
  return `<div class="state">${state}</div>
<dialog id="lock-dialog" aria-labelledby="lock-dialog-title">
<h2 id="lock-dialog-title">${locked ? "Unlock" : "Lock"} the rule for mail?</h2>
<ul>${means.map((line) => `<li>${escaped(line)}</li>`).join("")}</ul>
<p role="alert" data-type="error" data-dialog-failure hidden></p>
<p class="actions"><button type="button" class="outline" data-close>Cancel</button> <button type="button" data-lock="${locked ? GATE_UNLOCKED : GATE_LOCKED}">${locked ? "Unlock" : "Lock"} with passkey</button></p>
</dialog>`;
}

export const actsData = (gate: Gate) => ({
  acts: gate.held.map(({ digest, text }) => ({ digest, text })),
  gate: { locked: gate.locked, rules: gate.rules, proposed: gate.proposed },
  actTypes: { approved: ACT_APPROVED, rejected: ACT_REJECTED, rules: RULE_SET },
  actsPath: APPROVALS_CONTEXT,
});

// Inlined into ACTS_SCRIPT via .toString().
export const mailBodiesOf = (act: {
  text: string | null;
  html: string | null;
}) => [
  ...(act.text ? [{ label: act.html ? "Text part" : "", body: act.text }] : []),
  ...(act.html
    ? [
        {
          label: act.text
            ? "HTML part, which most mail programs show in place of the text. Its source:"
            : "This mail has no plain text. Its HTML source:",
          body: act.html,
        },
      ]
    : []),
  ...(act.text || act.html ? [] : [{ label: "", body: "(no text)" }]),
];

// Runs after approvals-page.ts SCRIPT and shares its helpers.
export const ACTS_SCRIPT = `
const mailBodiesOf = ${mailBodiesOf.toString()};
for (const held of data.acts) {
  const row = document.getElementById("act-" + held.digest);
  const act = JSON.parse(held.text);
  const parts = row.querySelector("[data-parts]");
  // who it is from and where an answer goes come first: they are what a forged mail changes
  parts.append(factRow("From", act.from), factRow("Replies go to", act.replyTo || act.from), factRow("To", act.to.join(", ")));
  if (act.cc.length) parts.append(factRow("Copy to", act.cc.join(", ")));
  parts.append(factRow("Subject", act.subject));
  // a part's own words (which part it is, and what a mail program shows) stay over its text
  for (const part of mailBodiesOf(act)) parts.append(factRow("Body", part.body, { block: true, note: part.label }));
  for (const file of act.attachments) parts.append(factRow("Attached", file.filename + " (" + file.contentType + ", " + file.size + " bytes)"));
  row.querySelector("[data-text]").textContent = held.text;
  sha256(enc.encode(held.text)).then((digest) => {
    const good = hex(digest) === held.digest;
    row.querySelector("[data-check]").textContent = good ? "Checked: this is exactly what will be sent. Mail " + held.digest.slice(0, 12) + "." : "This is not the mail that waits, so it cannot be approved here.";
    if (good) row.dataset.checked = held.digest;
    row.querySelector("[data-pick]").disabled = !good;
    row.querySelector("[data-pick]").checked = tickedAtOpen(held.digest, good, wanted);
  });
}

const acts = document.querySelector("[data-acts]");
if (acts) {
  const chosen = () => [...acts.querySelectorAll("[data-pick]:checked")].map((box) => box.dataset.pick);
  acts.querySelector("[data-approve]").addEventListener("click", () => {
    const about = chosen();
    if (!about.length) return noneChosen();
    sign({ path: data.actsPath, type: data.actTypes.approved, about }).catch(fail);
  });
  acts.querySelector("[data-reject]").addEventListener("click", () => {
    const about = chosen();
    if (!about.length) return noneChosen();
    const reason = prompt("Why do you reject it?");
    if (reason) sign({ path: data.actsPath, type: data.actTypes.rejected, about, payload: { reason } }).catch(fail);
  });
}

// A change of the rules goes with the session alone when the gate takes it so (open, or a rule
// that holds more), and is signed when the gate says it needs a signature.
async function setActRules(rules) {
  const answer = await fetch("${ACT_RULES_PATH}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rules }) });
  if (answer.ok) return location.reload();
  const { error, signed } = await answer.json();
  if (!signed) throw new Error(error);
  await sign({ path: data.actsPath, type: data.actTypes.rules, payload: { rules } });
}
const actRule = document.querySelector("[data-act-rule]");
actRule.addEventListener("submit", (event) => {
  event.preventDefault();
  const listed = (field) => field.value.split(/[\\s,]+/).filter(Boolean);
  const to = listed(actRule.elements.to);
  const notTo = listed(actRule.elements.notTo);
  // mail has one rule: a new one takes the place of the one before it
  setActRules([{ verb: "email.send", ...(to.length && { to }), ...(notTo.length && { notTo }), ...(actRule.elements.exceptConfig.checked && { exceptConfig: true }) }]).catch(fail);
});
for (const button of document.querySelectorAll("[data-drop-act-rule]"))
  button.addEventListener("click", () =>
    setActRules(data.gate.rules.filter((rule, index) => String(index) !== button.dataset.dropActRule)).catch(fail));
// A proposed rule is approved as a held act is: ticked, read, approved. Each rule is a signed
// statement of its own, so each chosen rule asks for the key once. A rule for a request with a
// secret is signed as that secret's own rule, and a rule for an act as the new list of rules;
// either statement names the proposal, so the gate knows it is done.
const proposals = document.querySelector("[data-proposals]");
if (proposals) {
  const chosen = () => [...proposals.querySelectorAll("[data-pick]:checked")].map((box) => data.gate.proposed.find((proposal) => proposal.id === box.dataset.pick));
  proposals.querySelector("[data-approve]").addEventListener("click", async () => {
    if (!chosen().length) return noneChosen();
    let approved = 0;
    try {
      for (const { id, rule } of chosen()) {
        if ("secret" in rule) {
          const { secret, ...words } = rule;
          await sign({ path: secret, type: data.types.rule, payload: { rule: words, proposal: id } }, true);
        } else {
          await sign({ path: data.actsPath, type: data.actTypes.rules, payload: { rules: [rule], proposal: id } }, true);
        }
        approved += 1;
      }
      if (approved) location.reload();
    } catch (error) {
      fail(approved ? new Error(approved + " approved, and then: " + (error && error.message || error) + " Load the page again to see what waits.") : error);
    }
  });
  // A no takes the session alone: a proposal holds nothing, so nothing is let through.
  proposals.querySelector("[data-reject]").addEventListener("click", async () => {
    try {
      const ids = chosen().map((proposal) => proposal.id);
      if (!ids.length) return noneChosen();
      for (const id of ids) {
        const answer = await fetch("${PROPOSALS_PATH}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reject: id }) });
        if (!answer.ok) throw new Error((await answer.json()).error);
      }
      location.reload();
    } catch (error) {
      fail(error);
    }
  });
}
// THE LOCK IS CONFIRMED IN A DIALOG that says what the press means. The button beside the state
// opens it; Cancel and Escape close it; its own button signs. What goes wrong is said in the
// dialog, which stays open: the page's own failure line is behind it.
for (const opener of document.querySelectorAll("[data-opens]"))
  opener.addEventListener("click", () => document.getElementById(opener.dataset.opens).showModal());
for (const dialog of document.querySelectorAll("dialog")) {
  const said = dialog.querySelector("[data-dialog-failure]");
  dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
  dialog.querySelector("[data-lock]").addEventListener("click", (event) =>
    sign({ path: data.actsPath, type: event.target.dataset.lock }).catch((error) => {
      said.textContent = String(error && error.message || error);
      said.hidden = false;
    }));
}

if (wanted) document.getElementById("act-" + wanted)?.scrollIntoView({ block: "center" });
`;

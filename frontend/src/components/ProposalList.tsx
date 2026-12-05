"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  errorMessage,
  getProviderJson,
  ProviderApiError,
  type DaoMember,
  type DaoState,
  type Proposal,
  type ProposalVote,
  type StudentState
} from "@/lib/provider-api";
import { formatEther, getAddress, parseEther, toBeHex } from "ethers";
import { pinProposalDocument, uploadProposalDocument } from "@/lib/proposal-ipfs";
import { sendMemberTransaction, sendProposalTransaction } from "@/lib/proposal-transactions";
import VoteCastAction from "./VoteCastAction";

export function DateTime({ value }: { value: number }) {
  const date = new Date(value * 1000);
  return <time dateTime={date.toISOString()}>{date.toISOString().replace("T", " ").slice(0, 16)} UTC</time>;
}

export function ProposalEntries({ entries }: { entries: Proposal[] }) {
  if (entries.length === 0) return <p className="meta">No proposals to show.</p>;
  return (
    <ul className="proposal-list">
      {entries.map(proposal => (
        <li key={proposal.id}>
          <a className="proposal-link" href={`/proposals/${proposal.id}`}>
            <span className="proposal-list-entry">
              <strong>{proposal.title}</strong>
              <span className="meta">Proposal #{proposal.id}</span>
              <span className="meta">Budget {proposal.totalBudget} ETH · {proposal.phases.length} {proposal.phases.length === 1 ? "phase" : "phases"}</span>
              <span className="meta">Vote #{proposal.vote.id} · {proposal.vote.voteClass} · {proposal.vote.status}</span>
            </span>
            <span className="proposal-list-status">
              <span className={`status ${proposal.status}`}>{proposal.status}</span>
              {proposal.vote.status === "open" && <span className="meta">Ends <DateTime value={proposal.vote.finalDeadline} /></span>}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function localTimestamp(value: FormDataEntryValue | null) {
  if (typeof value !== "string" || !value) throw new Error("Choose a valid phase deadline.");
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) throw new Error("Choose a valid phase deadline.");
  return Math.floor(instant.getTime() / 1000);
}

function VoteEntries({
  votes,
  student,
  onVoted
}: {
  votes: ProposalVote[];
  student: StudentState | null | undefined;
  onVoted: () => Promise<void>;
}) {
  if (votes.length === 0) return <p className="meta">No votes have been created.</p>;
  return (
    <ul className="review-list">
      {votes.map(vote => (
        <li key={vote.id} id={`vote-${vote.id}`}>
          <div className="review-row">
            <strong>Vote #{vote.id} · {vote.voteClass}</strong>
            <span className={`status ${vote.status}`}>{vote.status === "open" ? "open" : vote.passed ? "passed" : "not passed"}</span>
          </div>
          <p className="meta">{vote.action === "proposal" ? `Proposal #${vote.actionData}` : vote.action === "kick" ? "Member removal vote" : vote.action === "phase" ? "Project phase vote" : "Governance vote"} · {vote.participation} of {vote.snapshotSize} eligible members · {vote.yes} Yes / {vote.no} No / {vote.abstain} Abstain</p>
          <p className="meta">Initial deadline <DateTime value={vote.initialDeadline} /> · {vote.status === "open" ? "Current deadline" : "Final deadline"} <DateTime value={vote.finalDeadline} />{vote.extended ? " · extended once" : ""}</p>
          {vote.voter && <p className="meta">{vote.voter.eligible
            ? "Your wallet was eligible in this vote's snapshot. The chain does not associate ballots with wallets."
            : "Your wallet was not in this vote's membership snapshot."}</p>}
          <VoteCastAction vote={vote} student={student} onVoted={onVoted} />
          <details className="technical-details">
            <summary>Voting rules</summary>
            <p className="meta">{vote.voteClass} vote. Abstentions count toward participation; Yes and No votes determine approval.</p>
          </details>
        </li>
      ))}
    </ul>
  );
}

function KickVoteForm({
  members,
  votes,
  student,
  onCreated
}: {
  members: DaoMember[];
  votes: ProposalVote[];
  student: StudentState;
  onCreated: () => Promise<void>;
}) {
  const [target, setTarget] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const availableMembers = members.filter(member => member.wallet.toLowerCase() !== student.wallet.toLowerCase());

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || busy || pending) return;
    const member = availableMembers.find(entry => entry.wallet === target);
    if (!member) return;
    const handle = member.usernameHandle ?? "this member";
    if (!window.confirm(`Start a high-risk removal vote against ${handle}? If the vote fails, another kick vote is blocked for three months.`)) return;
    setBusy(true);
    setFeedback("Preparing the removal vote...");
    try {
      const result = await sendMemberTransaction({ action: "kick", target }, setFeedback);
      if (!result.confirmed) {
        setPending(true);
        setFeedback(`Kick vote transaction ${result.hash} is still pending. Check the vote list before retrying.`);
        return;
      }
      setTarget("");
      await onCreated();
      setFeedback("High-risk removal vote created.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={event => void submit(event)}>
      <label>Member to remove
        <select value={target} onChange={event => setTarget(event.target.value)} required disabled={busy || pending}>
          <option value="">Select an active member</option>
          {availableMembers.map(member => {
            const activeKick = votes.some(vote => vote.action === "kick" && vote.status === "open" &&
              getAddress(toBeHex(BigInt(vote.actionData), 20)) === getAddress(member.wallet));
            const coolingDown = member.kickCooldownUntil * 1000 > Date.now();
            const disabled = activeKick || coolingDown;
            const reason = activeKick ? " · removal vote open" : coolingDown ? " · cooldown active" : "";
            return <option key={member.wallet} value={member.wallet} disabled={disabled}>
              {member.usernameHandle ?? "Member"} ({member.wallet.slice(0, 6)}…{member.wallet.slice(-4)}){reason}
            </option>;
          })}
        </select>
      </label>
      <button type="submit" disabled={!target || busy || pending || availableMembers.length === 0}>
        {busy ? "Preparing…" : pending ? "Transaction pending" : "Start removal vote"}
      </button>
      {feedback && <p className="feedback" role="status" aria-live="polite">{feedback}</p>}
      <p className="meta">Removal requires a high-risk vote. A failed vote starts a three-month cooldown.</p>
    </form>
  );
}

function ProposalForm({ wallet }: { wallet: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [phaseBudgets, setPhaseBudgets] = useState([""]);
  const phaseCount = phaseBudgets.length;
  const [file, setFile] = useState<File>();
  const [uploadedDocument, setUploadedDocument] = useState<{ file: File; cid: string; commitment: string; pinned: boolean }>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingConfirmation, setPendingConfirmation] = useState(false);
  const phaseBudgetTotal = phaseBudgets.reduce((total, budget) =>
    /^\d{1,60}(?:\.\d{1,18})?$/.test(budget) ? total + parseEther(budget) : total, 0n);

  function addWalletToPhase(index: number) {
    const input = document.getElementById(`phaseAssignees-${index}`) as HTMLInputElement | null;
    if (!input) return;
    const addresses = input.value.split(",").map(address => address.trim()).filter(Boolean);
    if (!addresses.some(address => address.toLowerCase() === wallet.toLowerCase())) {
      input.value = [...addresses, wallet].join(", ");
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    setBusy(true);
    setFeedback("");
    try {
      const fields = new FormData(form);
      if (!file) throw new Error("Attach a proposal document.");
      const title = fields.get("title");
      if (typeof title !== "string" || !title.trim()) {
        throw new Error("Enter a proposal title.");
      }
      const phases = Array.from({ length: phaseCount }, (_, index) => {
        const deadline = localTimestamp(fields.get(`phaseDeadline-${index}`));
        const assignees = String(fields.get(`phaseAssignees-${index}`) ?? "")
          .split(",").map(address => address.trim()).filter(Boolean);
        const phaseBudget = fields.get(`phaseBudget-${index}`);
        if (typeof phaseBudget !== "string" || !/^\d{1,60}(?:\.\d{1,18})?$/.test(phaseBudget) || parseEther(phaseBudget) === 0n) {
          throw new Error(`Enter a valid budget greater than zero for phase ${index + 1}.`);
        }
        return {
          description: fields.get(`phaseDescription-${index}`),
          deadline,
          budget: phaseBudget,
          assignees
        };
      });
      if (phases.some((phase, index) => index > 0 && phase.deadline <= phases[index - 1].deadline)) {
        throw new Error("Phase deadlines must be in increasing order.");
      }
      let document = uploadedDocument?.file === file ? uploadedDocument : undefined;
      if (!document) {
        setFeedback("Uploading the public document to IPFS...");
        const uploaded = await uploadProposalDocument(file);
        document = { file, ...uploaded, pinned: false };
        setUploadedDocument(document);
      }
      if (!document.pinned) {
        setFeedback(`Requesting a pin for public document ${document.cid}...`);
        await pinProposalDocument(document.cid);
        document = { ...document, pinned: true };
        setUploadedDocument(document);
      }
      const result = await sendProposalTransaction({
        action: "submit",
        title: title.trim(),
        cid: document.cid,
        commitment: document.commitment,
        phases
      }, setFeedback);
      if (!result.confirmed) {
        setPendingConfirmation(true);
        setFeedback(`Transaction ${result.hash} is still pending. The document is public at CID ${document.cid}.`);
        return;
      }
      setFeedback(`Proposal submitted. Public document CID: ${document.cid}`);
      window.location.reload();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" disabled={busy || pendingConfirmation} onClick={() => dialog.current?.showModal()}>New proposal</button>
      <dialog ref={dialog} aria-labelledby="proposal-dialog-title">
        <form onSubmit={submit}>
          <div className="page-heading">
            <h2 id="proposal-dialog-title">New proposal</h2>
            <button className="secondary" type="button" disabled={busy || pendingConfirmation} onClick={() => dialog.current?.close()} aria-label="Close proposal form">×</button>
          </div>
          <label>Proposal document
            <input type="file" required onChange={event => {
              const nextFile = event.target.files?.[0];
              setFile(nextFile);
              setUploadedDocument(undefined);
            }} />
          </label>
          <p className="meta">The file and CID are public on IPFS and may be retained by other nodes even if unpinned. Do not upload confidential or personal information.</p>
          {uploadedDocument && <p className="meta">Uploaded {uploadedDocument.pinned ? "and pinned" : "(pin pending)"}: <code>{uploadedDocument.cid}</code></p>}
          <label>Proposal title<input name="title" required maxLength={128} /></label>
          <p className="meta">Total budget: {formatEther(phaseBudgetTotal)} ETH</p>
          <fieldset>
            <legend>Phases</legend>
            {Array.from({ length: phaseCount }, (_, index) => (
              <fieldset className="proposal-phase-fields" key={index}>
                <legend>Phase {index + 1}</legend>
                <label>Description<input name={`phaseDescription-${index}`} required maxLength={200} /></label>
                <label>Phase budget (ETH)<input name={`phaseBudget-${index}`} type="number" min="0" step="any" required value={phaseBudgets[index]} onChange={event => {
                  const budget = event.target.value;
                  setPhaseBudgets(current => current.map((value, budgetIndex) => budgetIndex === index ? budget : value));
                }} /></label>
                <label>Deadline<input name={`phaseDeadline-${index}`} type="datetime-local" required /></label>
                <label>Assigned wallet addresses<input id={`phaseAssignees-${index}`} name={`phaseAssignees-${index}`} required placeholder="0x..., 0x..." /></label>
                <button className="secondary" type="button" onClick={() => addWalletToPhase(index)}>Use my wallet</button>
                {phaseCount > 1 && <button className="secondary" type="button" onClick={() => setPhaseBudgets(current => current.slice(0, -1))}>Remove phase</button>}
              </fieldset>
            ))}
            <button className="secondary" type="button" disabled={phaseCount >= 10} onClick={() => setPhaseBudgets(current => [...current, ""])}>Add phase</button>
          </fieldset>
          <p className="meta">Add up to ten phases. The total budget is calculated from phase budgets; deadlines must be ordered.</p>
          <p className="meta">Dates use your local time. Proposal CID and on-chain voting data are public.</p>
          <p className="feedback" role="status" aria-live="polite">{feedback}</p>
          <div className="actions">
            <button type="submit" disabled={busy || pendingConfirmation}>Submit</button>
            <button className="secondary" type="button" disabled={busy || pendingConfirmation} onClick={() => dialog.current?.close()}>Cancel</button>
          </div>
        </form>
      </dialog>
      {feedback && !dialog.current?.open && <p className="feedback" role="status">{feedback}</p>}
    </>
  );
}

export default function ProposalList() {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [student, setStudent] = useState<StudentState | null>();
  const [dao, setDao] = useState<DaoState>();
  const [feedback, setFeedback] = useState("");
  const [loading, setLoading] = useState(true);
  const [members, setMembers] = useState<DaoMember[]>([]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setFeedback("");
    try {
      const [entries, state, currentDao] = await Promise.all([
        getProviderJson<Proposal[]>("/api/student/proposals"),
        getProviderJson<StudentState>("/api/student").catch(error => {
          if (error instanceof ProviderApiError && error.status === 401) return null;
          throw error;
        }),
        getProviderJson<DaoState>("/api/student/dao")
      ]);
      setProposals(entries);
      setStudent(state);
      setDao(currentDao);
      const currentMembers = await getProviderJson<DaoMember[]>("/api/student/members");
      setMembers(currentMembers);
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const ongoing = proposals.filter(proposal => proposal.vote.status === "open").slice(0, 4);
  const mine = student ? proposals.filter(proposal => proposal.proposer.toLowerCase() === student.wallet.toLowerCase()) : [];

  return (
    <>
      <h1>Proposals and votes</h1>
      {feedback && <p className="feedback" role="status">{feedback}</p>}
      {loading ? <p role="status">Loading DAO state...</p> : (
        <>
          {!student && <p className="meta">Connect your wallet to submit proposals or see your eligibility.</p>}
          {student?.membership === 1 && <section className="panel"><ProposalForm wallet={student.wallet} /></section>}
          {student && student.membership !== 1 && <section className="panel"><p>Join the DAO to create proposals.</p></section>}
          <section className="panel" id="open-votes">
            <div className="proposal-heading">
              <h2>Open votes</h2>
              {proposals.length > 4 && <a className="meta" href="#all-proposals">Show all</a>}
            </div>
            <ProposalEntries entries={ongoing} />
          </section>
          {student && (
            <section className="panel">
              <h2>My proposals</h2>
              <ProposalEntries entries={mine} />
            </section>
          )}
          <section className="panel">
            <h2>All governance votes</h2>
            <VoteEntries votes={dao?.votes ?? []} student={student} onVoted={refresh} />
          </section>
          <section className="panel" id="all-proposals">
            <h2>All proposals</h2>
            <ProposalEntries entries={proposals} />
          </section>
          {student?.membership === 1 && <section className="panel">
            <h2>Member removal</h2>
            <KickVoteForm members={members} votes={dao?.votes ?? []} student={student} onCreated={refresh} />
          </section>}
        </>
      )}
    </>
  );
}

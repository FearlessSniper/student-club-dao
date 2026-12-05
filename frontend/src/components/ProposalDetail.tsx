"use client";

import { useEffect, useState } from "react";
import { formatEther, parseEther } from "ethers";
import {
  errorMessage,
  getProviderJson,
  ProviderApiError,
  type DaoState,
  type Proposal,
  type StudentState
} from "@/lib/provider-api";
import { checkProposalPin, downloadProposalDocument } from "@/lib/proposal-ipfs";
import { sendProposalTransaction } from "@/lib/proposal-transactions";
import VoteCastAction from "./VoteCastAction";

function DateTime({ value }: { value: number }) {
  const date = new Date(value * 1000);
  return <time dateTime={date.toISOString()}>{date.toISOString().replace("T", " ").slice(0, 16)} UTC</time>;
}

export default function ProposalDetail({ id }: { id: string }) {
  const [proposal, setProposal] = useState<Proposal>();
  const [student, setStudent] = useState<StudentState | null>();
  const [dao, setDao] = useState<DaoState>();
  const [feedback, setFeedback] = useState("");
  const [pinStatus, setPinStatus] = useState<"checking" | "pinned" | "not-pinned" | "unavailable">("checking");
  const [busy, setBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState(false);
  const [withdrawalAmounts, setWithdrawalAmounts] = useState<Record<number, string>>({});
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    let active = true;
    Promise.all([
      getProviderJson<Proposal>(`/api/student/proposals/${encodeURIComponent(id)}`),
      getProviderJson<StudentState>("/api/student").catch(error => {
        if (error instanceof ProviderApiError && error.status === 401) return null;
        throw error;
      }),
      getProviderJson<DaoState>("/api/student/dao").catch(() => undefined)
    ]).then(([current, state, currentDao]) => {
      if (!active) return;
      setProposal(current);
      setStudent(state);
      setDao(currentDao);
      checkProposalPin(current.cid).then(pinned => {
        if (active) setPinStatus(pinned ? "pinned" : "not-pinned");
      }).catch(error => {
        if (active) {
          setPinStatus("unavailable");
          setFeedback(errorMessage(error));
        }
      });
    }).catch(error => {
      if (active) setFeedback(errorMessage(error));
    });
    return () => { active = false; };
  }, [id]);

  useEffect(() => {
    const deadline = proposal?.phases.find(phase => phase.status === "active" && phase.deadline > now)?.deadline;
    if (!deadline) return;
    const timer = window.setTimeout(() => setNow(Math.floor(Date.now() / 1000)), (deadline - now + 1) * 1000);
    return () => window.clearTimeout(timer);
  }, [now, proposal]);

  async function download() {
    if (!proposal || busy) return;
    setBusy(true);
    setFeedback("Retrieving the public IPFS document and checking its content commitment...");
    try {
      await downloadProposalDocument(proposal.cid, proposal.commitment);
      setFeedback("Document verified against the on-chain content commitment and downloaded.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function refreshVote() {
    const [current, state] = await Promise.all([
      getProviderJson<Proposal>(`/api/student/proposals/${encodeURIComponent(id)}`),
      getProviderJson<StudentState>("/api/student").catch(error => {
        if (error instanceof ProviderApiError && error.status === 401) return null;
        throw error;
      })
    ]);
    setProposal(current);
    setStudent(state);
    setDao(await getProviderJson<DaoState>("/api/student/dao"));
  }

  async function startPhaseContinuation(phaseId: number) {
    if (!proposal || busy || pendingAction) return;
    if (!window.confirm("Start a low-risk vote on whether to continue this project to its next phase?")) return;
    setBusy(true);
    setFeedback("Preparing the phase continuation transaction...");
    try {
      const result = await sendProposalTransaction({ action: "continue-phase", proposalId: proposal.id, phaseId }, setFeedback);
      if (!result.confirmed) {
        setPendingAction(true);
        setFeedback(`Continuation transaction ${result.hash} is still pending. Check the proposal before retrying.`);
        return;
      }
      try {
        await refreshVote();
        setFeedback("Continuation vote created. Eligible members can cast it below.");
      } catch (error) {
        setFeedback(`Continuation vote was created, but proposal details could not be refreshed: ${errorMessage(error)}`);
      }
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function withdrawPhaseBudget(phaseId: number) {
    if (!proposal || busy || pendingAction) return;
    const amount = withdrawalAmounts[phaseId];
    setBusy(true);
    setFeedback("Preparing the phase withdrawal transaction...");
    try {
      const result = await sendProposalTransaction({
        action: "withdraw-phase", proposalId: proposal.id, phaseId, amount
      }, setFeedback, "withdrawal");
      if (!result.confirmed) {
        setPendingAction(true);
        setFeedback(`Withdrawal transaction ${result.hash} is still pending. Check the proposal before retrying.`);
        return;
      }
      try {
        await refreshVote();
        setFeedback("Phase withdrawal confirmed.");
      } catch (error) {
        setFeedback(`Withdrawal confirmed, but proposal details could not be refreshed: ${errorMessage(error)}`);
      }
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  if (!proposal) {
    return (
      <>
        <a className="back-link" href="/proposals">Back to proposals</a>
        <p role="status">{feedback || "Loading proposal..."}</p>
      </>
    );
  }

  const vote = proposal.vote;
  const isAuthor = student?.wallet.toLowerCase() === proposal.proposer.toLowerCase();
  const yesNo = vote.yes + vote.no;
  const support = yesNo ? `${(100 * vote.yes / yesNo).toFixed(1)}% of Yes/No votes are Yes` : "No Yes/No votes are casted";
  const approvalThreshold = vote.voteClass === "high-risk" ? "two-thirds" : vote.voteClass === "low-risk" ? "30%" : "50%";
  const quorumThreshold = vote.voteClass === "high-risk" ? "50%" : vote.voteClass === "low-risk" ? "10%" : "30%";

  return (
    <>
      <a className="back-link" href="/proposals">Back to proposals</a>
      <div className="page-heading proposal-detail-heading">
        <h1>{proposal.title}</h1>
        <span className={`status ${proposal.status}`}>{proposal.status}</span>
      </div>
      <p className="meta">Proposal #{proposal.id}</p>
      <p className="feedback" role="status" aria-live="polite">{feedback}</p>
      <div className="review-layout">
        <section className="panel">
          <h2>Project summary</h2>
          <dl className="proposal-facts">
            <div><dt>Pin status</dt><dd>{pinStatus === "checking" ? "Checking..." : pinStatus === "pinned" ? "Pinned" : pinStatus === "not-pinned" ? "Not pinned" : "Unavailable"}</dd></div>
            <div><dt>Total budget</dt><dd>{proposal.totalBudget} ETH</dd></div>
            <div><dt>Total withdrawn</dt><dd>{proposal.withdrawn} ETH</dd></div>
          </dl>
          <button type="button" disabled={busy} onClick={() => void download()}>Verify and download document</button>
          <p className="meta">The proposal document is public. The download is checked against its on-chain record.</p>
          <details className="technical-details">
            <summary>Technical record</summary>
            <dl>
              <div><dt>Proposed by</dt><dd><code>{proposal.proposer}</code>{isAuthor ? " (you)" : ""}</dd></div>
              <div><dt>Document CID</dt><dd><code>{proposal.cid}</code></dd></div>
              <div><dt>Document commitment</dt><dd><code>{proposal.commitment}</code></dd></div>
            </dl>
          </details>
          <h2>Phases</h2>
          {proposal.phases.length === 0 ? <p className="meta">No phases recorded.</p> : (
            <ol className="proposal-phases">
              {proposal.phases.map((phase, index) => (
                <li key={index}>
                  <h3>{phase.description}</h3>
                  <dl>
                    <div><dt>Status</dt><dd><span className={`status ${phase.status}`}>{phase.status}</span></dd></div>
                    <div><dt>Deadline</dt><dd><DateTime value={phase.deadline} /></dd></div>
                    <div><dt>Budget</dt><dd>{phase.budget} ETH</dd></div>
                    <div><dt>Withdrawn</dt><dd>{phase.withdrawn} ETH</dd></div>
                  </dl>
                  {phase.assignees.length > 0 && (
                    <details className="technical-details">
                      <summary>Assigned wallet addresses</summary>
                      {phase.assignees.map(address => <code className="assignee" key={address}>{address}</code>)}
                    </details>
                  )}
                  {student && proposal.status === "active" && phase.status === "active" &&
                    phase.deadline >= now && phase.assignees.some(address => address.toLowerCase() === student.wallet.toLowerCase()) &&
                    parseEther(phase.withdrawn) < parseEther(phase.budget) && (
                    <form className="fund-form" onSubmit={event => {
                      event.preventDefault();
                      void withdrawPhaseBudget(index);
                    }}>
                      <label htmlFor={`withdraw-amount-${index}`}>Withdraw from this phase (ETH)</label>
                      <div className="fund-controls">
                        <input
                          id={`withdraw-amount-${index}`}
                          type="number"
                          min="0"
                          step="any"
                          max={formatEther(parseEther(phase.budget) - parseEther(phase.withdrawn))}
                          required
                          value={withdrawalAmounts[index] ?? ""}
                          disabled={busy || pendingAction}
                          onChange={event => setWithdrawalAmounts(current => ({ ...current, [index]: event.target.value }))}
                        />
                        <button type="submit" disabled={busy || pendingAction}>
                          {busy ? "Sending…" : pendingAction ? "Transaction pending" : "Withdraw"}
                        </button>
                      </div>
                      <p className="meta">Available in this phase: {formatEther(parseEther(phase.budget) - parseEther(phase.withdrawn))} ETH</p>
                    </form>
                  )}
                  {student?.membership === 1 && proposal.status === "active" && phase.status === "active" &&
                    index < proposal.phases.length - 1 && phase.deadline <= now && (
                    <button type="button" disabled={busy || pendingAction} onClick={() => void startPhaseContinuation(index)}>
                      {pendingAction ? "Transaction pending" : "Start continuation vote"}
                    </button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>
        <section className="panel">
          <h2>Vote #{vote.id}</h2>
          <p><span className={`status ${vote.status}`}>{vote.status === "open" ? "open" : vote.passed ? "passed" : "not passed"}</span></p>
          <dl className="proposal-facts">
            <div><dt>Initial deadline</dt><dd><DateTime value={vote.initialDeadline} /></dd></div>
            <div><dt>{vote.status === "open" ? "Current deadline" : "Final deadline"}</dt><dd><DateTime value={vote.finalDeadline} /></dd></div>
          </dl>
          <p className="vote-support">{support}</p>
          <dl className="vote-counts" aria-label="Recorded vote counts">
            {(["yes", "no", "abstain"] as const).map(key => (
              <div key={key}><dt>{key}</dt><dd>{vote[key]}</dd></div>
            ))}
          </dl>
          <p className="meta">{vote.participation} of {vote.snapshotSize} eligible members participated. Abstentions count toward quorum but not approval.</p>
          <details className="technical-details">
            <summary>Voting rules and record</summary>
            <dl>
              <div><dt>Vote class</dt><dd>{vote.voteClass}</dd></div>
              <div><dt>Action</dt><dd>{vote.action}{vote.action === "phase" ? ` · phase ${vote.phaseId}` : ""}</dd></div>
              <div><dt>Eligibility snapshot</dt><dd>{vote.snapshotSize} members</dd></div>
              <div><dt>Quorum requirement</dt><dd>{quorumThreshold}</dd></div>
              <div><dt>Approval requirement</dt><dd>{approvalThreshold} of Yes and No votes</dd></div>
              <div><dt>Extension used</dt><dd>{vote.extended ? "Yes" : "No"}</dd></div>
            </dl>
          </details>
          {vote.voter && (
            <p className="meta">{vote.voter.eligible
              ? "Your wallet was eligible in the vote snapshot. The chain does not associate ballots with wallets."
              : "Your wallet was not eligible in the vote snapshot."}</p>
          )}
          <VoteCastAction vote={vote} student={student} onVoted={refreshVote} />
          {dao?.votes.filter(entry => entry.action === "phase" && entry.actionData === proposal.id).map(phaseVote => (
            <section className="vote-cast" key={phaseVote.id}>
              <h3>Phase {Number(phaseVote.phaseId) + 1} continuation vote #{phaseVote.id}</h3>
              <p className="meta">{phaseVote.participation} of {phaseVote.snapshotSize} participated · {phaseVote.yes} Yes / {phaseVote.no} No / {phaseVote.abstain} Abstain</p>
              <VoteCastAction vote={phaseVote} student={student} onVoted={refreshVote} />
            </section>
          ))}
        </section>
      </div>
    </>
  );
}

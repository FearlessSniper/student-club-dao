"use client";

import { useEffect, useState } from "react";
import {
  errorMessage,
  getRelayerJson,
  getWallet,
  type ProposalVote,
  type StudentState
} from "@/lib/provider-api";
import { relayExtendVote, relayFinalizeVote, sendVoteTransaction } from "@/lib/proposal-transactions";
import { deriveWalletIdentity, generateVoteProof, voteCastStorageKey } from "@/lib/voting";

const choices = [
  { value: 1, label: "Yes" },
  { value: 2, label: "No" },
  { value: 3, label: "Abstain" }
];

export default function VoteCastAction({
  vote,
  student,
  onVoted
}: {
  vote: ProposalVote;
  student: StudentState | null | undefined;
  onVoted: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [castState, setCastState] = useState<{ storageKey: string; hasVoted: boolean }>();
  const storageKey = student ? voteCastStorageKey(vote.id, vote.initialDeadline, student.wallet) : undefined;

  useEffect(() => {
    if (!storageKey) {
      setCastState(undefined);
      return;
    }
    try {
      setCastState({ storageKey, hasVoted: window.localStorage.getItem(storageKey) === "1" });
    } catch {
      setCastState({ storageKey, hasVoted: false });
    }
  }, [storageKey]);

  useEffect(() => {
    const deadline = now < vote.initialDeadline ? vote.initialDeadline : vote.finalDeadline;
    if (deadline <= now) return;
    const timer = window.setTimeout(() => setNow(Math.floor(Date.now() / 1000)), (deadline - now + 1) * 1000);
    return () => window.clearTimeout(timer);
  }, [now, vote.finalDeadline, vote.initialDeadline]);

  if (vote.status !== "open") return null;
  const castStateReady = Boolean(storageKey && castState?.storageKey === storageKey);
  const hasVoted = Boolean(castStateReady && castState?.hasVoted);
  const canCast = Boolean(student && castStateReady && !hasVoted && vote.voter?.eligible && vote.participation < vote.snapshotSize && now < vote.finalDeadline);
  const canCloseEarly = vote.snapshotSize > 0 && vote.participation === vote.snapshotSize;
  const quorumRequired = vote.voteClass === "low-risk" ? 10 : vote.voteClass === "regular" ? 30 : 50;
  const quorumMet = vote.participation * 100 >= vote.snapshotSize * quorumRequired;
  const canExtend = now >= vote.initialDeadline && !vote.extended && !quorumMet;
  const canFinalize = canCloseEarly || now >= vote.finalDeadline;
  if (!canCast && !canExtend && !canFinalize && !hasVoted) return null;

  async function finalize() {
    if (busy || pending) return;
    setBusy(true);
    setFeedback("Finalizing the vote...");
    try {
      await relayFinalizeVote(vote.id);
      setPending(true);
      setFeedback("Vote closed. Refreshing results...");
      try {
        await onVoted();
      } catch (error) {
        setFeedback(`Vote was closed, but the latest results could not be refreshed: ${errorMessage(error)}`);
      }
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function extend() {
    if (busy || pending) return;
    setBusy(true);
    setFeedback("Extending the vote...");
    try {
      await relayExtendVote(vote.id);
      setPending(true);
      setFeedback("Vote extended. Refreshing deadline...");
      try {
        await onVoted();
        setPending(false);
      } catch (error) {
        setFeedback(`Vote was extended, but the latest state could not be refreshed: ${errorMessage(error)}`);
      }
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function cast(choice: number) {
    if (!student || !vote.voter?.eligible || busy || pending) return;
    setBusy(true);
    setFeedback("Loading this vote's membership snapshot...");
    try {
      const { commitments, chainId } = await getRelayerJson<{ commitments: string[]; chainId: string }>(
        `/api/student/votes/${encodeURIComponent(vote.id)}/proof-data`
      );
      const wallet = getWallet();
      const network = await wallet.request({ method: "eth_chainId" });
      if (typeof network !== "string" || BigInt(network) !== BigInt(chainId)) {
        throw new Error("Switch your wallet to the DAO’s configured network.");
      }
      setFeedback("Sign the Semaphore identity message in your wallet...");
      const identity = await deriveWalletIdentity(student.wallet);
      setFeedback("Generating the Semaphore proof. The first proof can take a few minutes...");
      const proof = await generateVoteProof(identity, commitments, choice, vote.id);
      const result = await sendVoteTransaction(vote.id, choice, proof, chainId, setFeedback);
      if (!result.confirmed) {
        setPending(true);
        setFeedback(`Relayed vote ${result.hash} is still pending. Refresh before trying again.`);
        return;
      }
      const confirmedStorageKey = voteCastStorageKey(vote.id, vote.initialDeadline, student.wallet);
      let reminderSaved = true;
      try {
        window.localStorage.setItem(confirmedStorageKey, "1");
      } catch {
        reminderSaved = false;
      }
      setCastState({ storageKey: confirmedStorageKey, hasVoted: true });
      setPending(true);
      setFeedback(reminderSaved
        ? "Vote confirmed. Refreshing results..."
        : "Vote confirmed. Browser storage is unavailable, so this reminder may not survive a reload.");
      try {
        await onVoted();
      } catch (error) {
        setFeedback(`Vote was confirmed, but the latest results could not be refreshed: ${errorMessage(error)}`);
      }
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="vote-cast">
      {canExtend && <button type="button" disabled={busy || pending} onClick={() => void extend()}>
        {busy ? "Extending..." : "Extend vote"}
      </button>}
      {canFinalize && <button type="button" disabled={busy || pending} onClick={() => void finalize()}>
        {busy ? "Finalizing..." : "Finalize vote"}
      </button>}
      {canCast && <>
        <p className="meta">Your choice is public on-chain. The DAO relayer submits the transaction, not your wallet.</p>
        <div className="actions" role="group" aria-label={`Cast a vote on vote ${vote.id}`}>
          {choices.map(({ value, label }) => (
            <button key={value} type="button" disabled={busy || pending} onClick={() => void cast(value)}>
              {busy ? "Preparing..." : label}
            </button>
          ))}
        </div>
      </>}
      {hasVoted && <p className="meta">A vote was already confirmed from this browser for this wallet. The chain does not associate ballots with wallets.</p>}
      {feedback && <p className="feedback" role="status" aria-live="polite">{feedback}</p>}
    </div>
  );
}

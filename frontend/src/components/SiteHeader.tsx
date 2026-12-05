"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import {
  errorMessage,
  getProviderJson,
  postProvider,
  ProviderApiError,
  type DaoState,
  type StudentState
} from "@/lib/provider-api";

function shortWallet(wallet: string) {
  return `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
}

export default function SiteHeader() {
  const pathname = usePathname();
  const [student, setStudent] = useState<StudentState | null>();
  const [dao, setDao] = useState<DaoState>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const [currentStudent, currentDao] = await Promise.all([
      getProviderJson<StudentState>("/api/student").catch(error => {
        if (error instanceof ProviderApiError && error.status === 401) return null;
        throw error;
      }),
      getProviderJson<DaoState>("/api/student/dao")
    ]);
    setStudent(currentStudent);
    setDao(currentDao);
  }, []);

  useEffect(() => {
    const onSessionChanged = () => { void refresh().catch(error => setFeedback(errorMessage(error))); };
    void refresh().catch(error => setFeedback(errorMessage(error)));
    window.addEventListener("student-session-changed", onSessionChanged);
    return () => window.removeEventListener("student-session-changed", onSessionChanged);
  }, [refresh]);

  async function signOut() {
    if (busy) return;
    setBusy(true);
    setFeedback("");
    try {
      await postProvider("/api/student/logout", {});
      await refresh();
      window.dispatchEvent(new Event("student-session-changed"));
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const eligibleOpenVotes = dao?.votes.filter(vote =>
    vote.status === "open" && vote.voter?.eligible
  ) ?? [];
  const memberHandle = dao?.membership?.status === 1 ? dao.membership.usernameHandle : null;
  const label = student ? memberHandle || shortWallet(student.wallet) : "Visitor";

  return (
    <header className="site-header">
      <div className="shell site-header-content">
        <div className="header-main">
          <a href="/" className="brand">{dao?.organisation || "Student Club"}</a>
          <nav className="primary-nav" aria-label="Main navigation">
            <a href="/" aria-current={pathname === "/" ? "page" : undefined}>Overview</a>
            <a href="/proposals" aria-current={pathname.startsWith("/proposals") ? "page" : undefined}>Proposals</a>
            <a href="/account" aria-current={pathname.startsWith("/account") ? "page" : undefined}>Account</a>
          </nav>
        </div>
        <div className="header-actions">
          {eligibleOpenVotes.length > 0 && (
            <a className="vote-notification" href={`/proposals#vote-${eligibleOpenVotes[0].id}`} aria-label={`${eligibleOpenVotes.length} open vote${eligibleOpenVotes.length === 1 ? "" : "s"} for which your wallet is eligible`}>
              <span aria-hidden="true">🔔</span> <span>{eligibleOpenVotes.length}</span>
            </a>
          )}
          <span className="header-user">{label}</span>
          {student ? (
            <button className="header-signout" type="button" disabled={busy} onClick={() => void signOut()}>
              {busy ? "Signing out…" : "Sign out"}
            </button>
          ) : <a className="header-signin" href="/account#sign-in">Sign in</a>}
        </div>
      </div>
      {feedback && <p className="header-feedback" role="alert">{feedback}</p>}
    </header>
  );
}

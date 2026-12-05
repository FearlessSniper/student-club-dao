import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Review, ReviewStatus, ReviewStore } from "./store";

export function renderPage(title: string, content: ReactNode) {
  return "<!doctype html>" + renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · Student Club DAO`}</title>
        <link rel="stylesheet" href="/assets/provider.css" />
      </head>
      <body>
        <header className="site-header">
          <div className="shell header-row">
            <a href="/reviewer" className="brand">Student Club DAO · Reviewer</a>
          </div>
        </header>
        <main className="shell">{content}</main>
      </body>
    </html>
  );
}

function Status({ status }: { status: ReviewStatus }) {
  return <span className={`status ${status}`}>{status}</span>;
}

function DateTime({ time }: { time: number }) {
  const date = new Date(time);
  return <time dateTime={date.toISOString()}>{date.toISOString().replace("T", " ").slice(0, 16)} UTC</time>;
}

export function reviewerLoginPage(error?: string) {
  return renderPage("Reviewer sign-in", <>
    <h1>Reviewer sign-in</h1>
    <section className="panel narrow">
      {error && <p className="feedback" role="alert">{error}</p>}
      <form method="post" action="/reviewer/login">
        <label>Username<input name="username" autoComplete="username" required /></label>
        <label>Password<input type="password" name="password" autoComplete="current-password" required /></label>
        <button type="submit">Sign in</button>
      </form>
    </section>
  </>);
}

export function reviewerQueuePage(reviews: Review[], status: ReviewStatus, csrf: string) {
  const statuses: ReviewStatus[] = ["pending", "approved", "rejected"];
  return renderPage("Review queue", <>
    <div className="page-heading">
      <h1>Review queue</h1>
      <form method="post" action="/reviewer/logout">
        <input type="hidden" name="csrf" value={csrf} />
        <button type="submit" className="secondary">Sign out</button>
      </form>
    </div>
    <nav className="status-filter" aria-label="Filter by review status">
      {statuses.map(option => (
        <a key={option} href={`/reviewer?status=${option}`} aria-current={option === status ? "page" : undefined}>{option}</a>
      ))}
    </nav>
    <section className="panel">
      <h2 className="capitalized">{status} reviews</h2>
      {reviews.length === 0 && <p>No {status} reviews.</p>}
      <ul className="review-list">
        {reviews.map(review => (
          <li key={review.id} className="review-row">
            <div>
              <a className="review-link" href={`/reviewer/reviews/${review.id}`}>
                {review.studentName ?? "Name unavailable (legacy record)"}
              </a>
              <p className="meta">Year {review.yearId} · Revision {review.revision} · <DateTime time={review.updatedAt} /></p>
            </div>
            <Status status={review.status} />
          </li>
        ))}
      </ul>
    </section>
  </>);
}

export function reviewerDetailPage(
  review: Review,
  revisions: ReturnType<ReviewStore["revisions"]>,
  audit: ReturnType<ReviewStore["audit"]>,
  csrf: string,
  notice?: string
) {
  return renderPage("Evidence review", <>
    <a className="back-link" href={`/reviewer?status=${review.status}`}>Back to {review.status} reviews</a>
    <div className="page-heading">
      <h1>{review.studentName ?? "Name unavailable (legacy record)"}</h1>
      <Status status={review.status} />
    </div>
    {notice && <p className="feedback" role="status">{notice}</p>}
    <div className="review-layout">
      <section className="panel">
        <h2>Student identity evidence</h2>
        <dl>
          <dt>Student name</dt><dd>{review.studentName ?? "Not recorded in this older review"}</dd>
          {!review.studentName && <><dt>Previous student reference</dt><dd>{review.studentReference}</dd></>}
          <dt>Academic year</dt><dd>{review.yearId}</dd>
          <dt>Wallet</dt><dd><code>{review.wallet}</code></dd>
          <dt>Public Semaphore commitment</dt><dd><code>{review.subjectCommitment}</code></dd>
        </dl>
        {revisions.map((entry, index) => (
          <details key={entry.revision} open={index === 0}>
            <summary>Revision {entry.revision} · <DateTime time={entry.createdAt} /></summary>
            {index > 0 && <p>
              {entry.studentName ? `Student name ${entry.studentName}` : `Previous student reference ${entry.studentReference}`}
              {" · "}<code>{entry.subjectCommitment}</code>
            </p>}
            <p className="evidence-text">{entry.evidence}</p>
          </details>
        ))}
      </section>
      <div>
        {review.status === "pending" && (
          <section className="panel">
            <h2>Record a decision</h2>
            <form method="post" action={`/reviewer/reviews/${review.id}/decision`}>
              <input type="hidden" name="csrf" value={csrf} />
              <input type="hidden" name="revision" value={review.revision} />
              <label>Decision reason<textarea required name="reason" rows={3} maxLength={1000} /></label>
              <div className="actions">
                <button type="submit" name="decision" value="approved">Approve</button>
                <button className="secondary" type="submit" name="decision" value="rejected">Reject</button>
              </div>
            </form>
          </section>
        )}
        {review.status === "approved" && (
          <section className="panel">
            <h2>Attestation</h2>
            <p>{review.attestation ? "An attestation has been issued for this review." : "Issue a signed attestation for the approved wallet."}</p>
            <form method="post" action={`/reviewer/reviews/${review.id}/issue`}>
              <input type="hidden" name="csrf" value={csrf} />
              <button type="submit">{review.attestation ? "Check or renew attestation" : "Issue attestation"}</button>
            </form>
          </section>
        )}
        <section className="panel">
          <h2>Audit history</h2>
          {audit.length === 0 && <p>No decisions recorded.</p>}
          <ul className="review-list">
            {audit.map((entry, index) => (
              <li key={index}>
                <strong className="capitalized">{entry.action}</strong>
                <p className="meta">{entry.actor} · Revision {entry.revision} · <DateTime time={entry.createdAt} /></p>
                <p className="evidence-text">{entry.detail}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  </>);
}

export function errorPage(message: string, returnTo?: string) {
  return renderPage("Request failed", <>
    <h1>Request failed</h1>
    <p>{message}</p>
    <a href={returnTo ?? "/reviewer"}>Go back</a>
  </>);
}

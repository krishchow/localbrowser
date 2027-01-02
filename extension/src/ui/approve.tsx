/**
 * localbrowser addition. Not part of upstream.
 *
 * The approval prompt: one tool call that the policy of the gateway does not allow by itself.
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from './tabItem';

import type { ApprovalDetails, Change, Evidence, Picture } from '../approvalPrompter';
import type { PageMessage } from '../types';

const approvalId = new URLSearchParams(window.location.search).get('id') ?? '';

const WHO: Record<string, string> = {
  caller: 'A remote caller',
  agent: 'The agent on your inference machine',
};

const Value: React.FC<{ value: string | undefined }> = ({ value }) => value ? <>{value}</> : <span className='muted'>empty</span>;

const ChangeRow: React.FC<{ change: Change }> = ({ change }) => (
  <tr className={`change-${change.kind}`}>
    <th>{change.kind === 'added' ? 'Added' : change.kind === 'removed' ? 'Removed' : 'Changed'}</th>
    <td>
      <div className='muted'>{change.field}</div>
      {change.before !== undefined && <div><del><Value value={change.before} /></del></div>}
      {change.after !== undefined && <div><ins><Value value={change.after} /></ins></div>}
    </td>
  </tr>
);

const Shot: React.FC<{ picture: Picture, alt: string }> = ({ picture, alt }) => (
  <div className='trail-shot'><img alt={alt} src={`data:image/jpeg;base64,${picture.data}`} /></div>
);

const VERDICTS = {
  matches: 'Matches the plan',
  differs: 'Reviewer thinks this action does not match',
  unclear: 'Not enough to compare.',
};

// The part of the page with the changed fields, never larger than life.
const CloseUpView: React.FC<{ closeUp: NonNullable<Evidence['closeUp']>, firstSeenOnly: boolean }> = ({ firstSeenOnly, closeUp: { data, width, height, boxes, of } }) => {
  const description = firstSeenOnly ? 'newly seen' : 'changed';
  const around = 36;
  const top = Math.max(0, Math.min(...boxes.map(box => box.y)) - around);
  const bottom = Math.min(height, Math.max(...boxes.map(box => box.y + box.height)) + around);
  const right = Math.min(width, Math.max(...boxes.map(box => box.x + box.width), 0) + around);
  const left = Math.max(0, Math.min(...boxes.map(box => box.x)) - around);
  const [w, h] = [right - left, bottom - top];
  return (
    <div>
      <div className='evidence-title'>{of === 1 ? `The ${description} field` : boxes.length < of ? `${boxes.length} of the ${of} ${description} fields` : `The ${of} ${description} fields`}, outlined in red on the page too</div>
      <div className='evidence-close-up'>
        <div className='evidence-shot' style={{ maxWidth: w, aspectRatio: `${w} / ${h}` }}>
          <img alt={`The ${description} fields on the page`} src={`data:image/jpeg;base64,${data}`} style={{ position: 'absolute', maxWidth: 'none', width: `${width / w * 100}%`, left: `${-left / w * 100}%`, top: `${-top / h * 100}%` }} />
          {boxes.map((box, index) => <div key={index} className='evidence-box evidence-changed' style={{
            left: `${(box.x - left - 5) / w * 100}%`,
            top: `${(box.y - top - 5) / h * 100}%`,
            width: `${(box.width + 10) / w * 100}%`,
            height: `${(box.height + 10) / h * 100}%`,
          }} />)}
        </div>
      </div>
    </div>
  );
};

const ReviewNote: React.FC<{ note: string }> = ({ note }) => {
  const [expanded, setExpanded] = useState(false);
  if (note.length <= 180)
    return <>{note}</>;
  const first = note.match(/^.{1,175}?[.!?](?= )/u)?.[0];
  const space = note.lastIndexOf(' ', 160);
  const preview = first ?? (space > 0 ? note.slice(0, space) : Array.from(note).slice(0, 160).join('')) + '…';
  return <>
    {expanded ? note : preview}{' '}
    <button type='button' className='link-button' aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Show less' : 'Show more'}
    </button>
  </>;
};

// How the page differs from before the client touched it, compared by the gateway.
const ChangesView: React.FC<{ evidence: Evidence }> = ({ evidence: { trail, analysis } }) => (
  <>
    {analysis && (
      <div>
        <div className='evidence-title'>Second opinion from {analysis.model}</div>
        {analysis.verdict
          ? <div className={`analysis analysis-${analysis.verdict}`}>{VERDICTS[analysis.verdict]}<ul className='evidence-reasons'>{analysis.notes?.map((note, index) => <li key={index}><ReviewNote note={note} /></li>)}</ul></div>
          : <div className='muted'>Unavailable ({analysis.unavailable}).</div>}
      </div>
    )}
    {trail && (
      <div>
        <div className='evidence-title'>Form comparison</div>
        {trail.changes ? (
          <>
            <table className='evidence-table changes'><tbody>{trail.changes.changes.map((change, index) => <ChangeRow key={index} change={change} />)}</tbody></table>
            <div className='muted'>
              {trail.changes.changes.length === 0 && 'No form edits detected. '}
              {trail.changes.unchanged} {trail.changes.changes.length ? 'other ' : ''}field{trail.changes.unchanged === 1 ? '' : 's'} unchanged.
              {trail.changes.incomplete && ' Some fields could not be compared.'} Custom editors may be missed.
            </div>
          </>
        ) : <div className='muted'>No form comparison available.</div>}
      </div>
    )}
  </>
);

const StepsView: React.FC<{ trail: NonNullable<Evidence['trail']> }> = ({ trail }) => (
  <details className='trail'>
    <summary>Steps so far ({trail.steps.length + trail.earlierSteps}){trail.before ? ', with pictures' : ''}</summary>
    {trail.earlierSteps > 0 && <div className='muted'>{trail.earlierSteps} earlier steps are not listed.</div>}
    {trail.before && <div><div className='muted'>This page before the first action on it</div><Shot picture={trail.before} alt='The page before the first action' /></div>}
    {trail.steps.map(step => (
      <div key={step.n} className='trail-step'>
        <div>{step.n}. {step.what}{step.outcome !== 'ran' && <strong> ({step.outcome})</strong>}</div>
        {step.changes.length > 0 && <table className='evidence-table changes'><tbody>{step.changes.map((change, index) => <ChangeRow key={index} change={change} />)}</tbody></table>}
        {step.picture && <Shot picture={step.picture} alt={`The page after step ${step.n}`} />}
      </div>
    ))}
  </details>
);

// What the gateway itself read from the page, kept apart from what the client says about it.
const EvidenceView: React.FC<{ evidence: Evidence }> = ({ evidence }) => {
  const { facts, screenshot } = evidence;
  const changes = evidence.trail?.changes?.changes ?? [];
  const added = changes.filter(change => change.kind === 'added').length;
  const changed = changes.filter(change => change.kind === 'changed').length;
  const removed = changes.length - added - changed;
  const form = facts?.form;
  const extra = form ? [form.more ? `${form.more} more` : '', form.hidden ? `${form.hidden} hidden` : ''].filter(Boolean).join(', ') : '';
  return (
    <div className='evidence'>
      {(evidence.formWarning || evidence.stakes) && <div className='analysis analysis-differs'>
        {evidence.formWarning && <div>Check the hidden fields or selected values before approving.</div>}
        {evidence.stakes && <div>{evidence.stakes === 'serious' ? 'The reviewer flagged serious consequences.' : 'The reviewer could not establish the consequences.'}</div>}
      </div>}
      {added > 0 && <div>
        <div className='evidence-title'>{added} {added === 1 ? 'field' : 'fields'} first seen · {changed} {changed === 1 ? 'value' : 'values'} changed{removed > 0 && ` · ${removed} no longer seen`}</div>
        <div className='muted'>“Added” means first seen since the initial view. Opening an existing form can reveal fields that already had values.</div>
      </div>}
      {evidence.closeUp && <CloseUpView closeUp={evidence.closeUp} firstSeenOnly={added > 0 && !changed} />}
      {evidence.claim && (
        <div>
          <div className='evidence-title'>How the client describes the target (not checked)</div>
          <div className='evidence-claim'>{evidence.claim}</div>
        </div>
      )}
      {evidence.plan && <div>
        <div className='evidence-title'>Runbook goal · Step {evidence.plan.number} of {evidence.plan.total}</div>
        <div className='review-summary'>{evidence.plan.goal}</div>
        {!!evidence.plan.upcoming.length && <details className='trail queue'>
          <summary>
            Next steps ({evidence.plan.upcoming.length})
            <span className='muted'>{evidence.plan.upcoming[0]}</span>
          </summary>
          {evidence.plan.upcoming.map((step, i) => <p className='review-summary' key={i}>{step}</p>)}
        </details>}
      </div>}
      <ChangesView evidence={evidence} />
      {evidence.reasons.length > 0 && (
        <div>
          <div className='evidence-title'>Why you are asked</div>
          <ul className='evidence-reasons'>{evidence.reasons.map((reason, index) => <li key={index}><ReviewNote note={reason} /></li>)}</ul>
        </div>
      )}
      {facts && (form || facts.input !== undefined) && (
        <div>
          <div className='evidence-title'>What the gateway read from the page</div>
          <table className='evidence-table'>
            <tbody>
              {facts.input !== undefined && <tr><th>It enters</th><td>{facts.input || <span className='muted'>nothing</span>}</td></tr>}
              {form && <tr><th>Sends to</th><td style={{ wordBreak: 'break-all' }}>{form.action} <span className='muted'>({form.method.toUpperCase()})</span></td></tr>}
              {form?.fields.map((field, index) => (
                <tr key={index}><th>{field.name}</th><td>{field.value || <span className='muted'>empty</span>}</td></tr>
              ))}
              {extra && <tr><th></th><td className='muted'>and {extra} field{form!.more + form!.hidden === 1 ? '' : 's'} not listed</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {screenshot?.box && (
        <div>
          <div className='evidence-title'>The target, at full size</div>
          {/* The picture at one image pixel per screen pixel, moved so the target sits in the middle. */}
          <div className='evidence-shot evidence-detail'>
            <img alt='The element the action targets' src={`data:image/jpeg;base64,${screenshot.data}`} style={{
              width: screenshot.width,
              left: `calc(50% - ${screenshot.box.x + screenshot.box.width / 2}px)`,
              top: `calc(50% - ${screenshot.box.y + screenshot.box.height / 2}px)`,
            }} />
            <div className='evidence-box' style={{
              left: `calc(50% - ${screenshot.box.width / 2}px)`,
              top: `calc(50% - ${screenshot.box.height / 2}px)`,
              width: screenshot.box.width,
              height: screenshot.box.height,
            }} />
          </div>
        </div>
      )}
      {screenshot ? (
        <div>
          <div className='evidence-title'>The whole page now{screenshot.box ? ', with the target outlined' : ''}</div>
          <div className='evidence-shot'>
            <img alt='The page the action runs on' src={`data:image/jpeg;base64,${screenshot.data}`} />
            {screenshot.box && <div className='evidence-box' style={{
              left: `${screenshot.box.x / screenshot.width * 100}%`,
              top: `${screenshot.box.y / screenshot.height * 100}%`,
              width: `${screenshot.box.width / screenshot.width * 100}%`,
              height: `${screenshot.box.height / screenshot.height * 100}%`,
            }} />}
          </div>
        </div>
      ) : <div className='muted'>No picture: the browser did not draw the page in time. Check the page itself, in the window behind this one.</div>}
      {evidence.trail && evidence.trail.steps.length > 0 && <StepsView trail={evidence.trail} />}
    </div>
  );
};

// The question in plain words, for the tools a prompt is usually about. Others are named as they are.
const ACTIONS: Record<string, string> = {
  browser_navigate: 'Open',
  browser_navigate_back: 'Go back to',
  browser_snapshot: 'Read',
  browser_take_screenshot: 'Take a picture of',
  browser_click: 'Click on',
  browser_type: 'Type on',
  browser_fill_form: 'Fill in a form on',
  browser_select_option: 'Choose an option on',
  browser_press_key: 'Press a key on',
  browser_file_upload: 'Upload a file to',
};

const countdown = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

// The question on top, details that scroll in the middle, and the answers always in view. The window
// grows to fit: Chrome's own "started debugging" bar takes height from it after it opens.
const Prompt: React.FC<{ title: React.ReactNode, from: React.ReactNode, footer: React.ReactNode, children?: React.ReactNode }> = ({ title, from, footer, children }) => {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    let tries = 0;
    const fit = () => {
      const missing = body.current ? body.current.scrollHeight - body.current.clientHeight : 0;
      const height = Math.min(window.outerHeight + missing, 860, window.screen.availHeight);
      if (missing > 0 && height > window.outerHeight && tries++ < 5)
        window.resizeTo(window.outerWidth, height);
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
  return (
    <div className='prompt'>
      <div className='prompt-body card-body' ref={body}>
        <header className='prompt-header'>
          <img className='page-logo' src='icons/icon-48.png' alt='' />
          <div>
            <h1 className='prompt-title'>{title}</h1>
            <div className='muted'>{from}</div>
          </div>
        </header>
        {children}
      </div>
      <footer className='prompt-footer'>{footer}</footer>
    </div>
  );
};

const ApproveApp: React.FC = () => {
  const [details, setDetails] = useState<ApprovalDetails | null | undefined>(undefined);
  const [secondsLeft, setSecondsLeft] = useState<number | undefined>(undefined);

  useEffect(() => {
    void chrome.runtime.sendMessage<PageMessage>({ type: 'getApproval', approvalId }).then(response => {
      setDetails(response?.details ?? null);
      if (response?.details)
        setSecondsLeft(response.details.timeoutSeconds);
    });
  }, []);

  useEffect(() => {
    if (secondsLeft === undefined || secondsLeft <= 0)
      return;
    const timer = setTimeout(() => setSecondsLeft(secondsLeft - 1), 1000);
    return () => clearTimeout(timer);
  }, [secondsLeft]);

  const [note, setNote] = useState('');
  const answer = (decision: 'once' | 'session' | 'deny') => {
    void chrome.runtime.sendMessage<PageMessage>({ type: 'resolveApproval', approvalId, decision, note });
  };
  const stopAll = () => {
    void chrome.runtime.sendMessage<PageMessage>({ type: 'stopAll' });
  };

  if (details === undefined)
    return null;
  if (details === null)
    return <Prompt title='Nothing to answer' from='This request is no longer waiting. You can close this window.' footer={null} />;

  const review = details.kind === 'review';
  const runbook = details.tool === 'session_runbook';
  const facts = details.evidence?.facts;
  const verb = facts?.verb ? facts.verb[0].toUpperCase() + facts.verb.slice(1) : '';
  const title = runbook ? 'Approve this runbook?' : facts
    ? <>{verb}{facts.label ? ` “${facts.label}”` : ''} on {details.site}?</>
    : review ? <>Approve this change on {details.site}?</>
      : <>{ACTIONS[details.tool] ?? `Use ${details.tool} on`} {details.site}?</>;
  const from = <>{WHO[details.role] ?? 'A client'}, in the session “{details.sessionName}”</>;
  const left = secondsLeft !== undefined && <span>{review ? 'Rejected' : 'Denied'} automatically in {countdown(secondsLeft)}</span>;

  if (review) {
    return (
      <Prompt title={title} from={from} footer={<>
        <textarea className='review-note' rows={2} maxLength={2000} aria-label='Optional note back to the agent' placeholder='Optional note back to the agent' value={note} onChange={event => setNote(event.target.value)} />
        <div className='prompt-buttons'>
          <Button variant='default' onClick={() => answer('deny')}>Reject</Button>
          <Button variant='primary' onClick={() => answer('once')}>Approve</Button>
        </div>
        <div className='prompt-small'>{left}</div>
      </>}>
        {runbook && <div className='muted'>{details.source && <>{details.source}. </>}{details.explain} Approving also lets this session use {details.site}.</div>}
        {!runbook && <div className='muted'>{facts ? 'Approve only the action above.' : 'The client is asking before it proceeds.'} The page is behind this window.</div>}
        {details.summary && <div><div className='evidence-title'>{runbook ? 'The steps you approve' : 'What the client says (not checked)'}</div><div className='review-summary'>{details.summary}</div></div>}
        {details.evidence && <EvidenceView evidence={details.evidence} />}
      </Prompt>
    );
  }
  return (
    <Prompt title={title} from={from} footer={<>
      {details.allowSession && <Button variant='primary' onClick={() => answer('session')}>Allow {details.site} for this session</Button>}
      <div className='prompt-buttons'>
        <Button variant='default' onClick={() => answer('deny')}>Deny</Button>
        <Button variant='default' onClick={() => answer('once')}>Allow once</Button>
      </div>
      <div className='prompt-small'>{left}<button className='link-button' title='Detach every session and deny everything that is waiting' onClick={stopAll}>Stop all sessions</button></div>
    </>}>
      <div className='prompt-target'><code>{details.tool}</code><span>{details.url}</span></div>
      {!details.allowSession && <div className='muted'>This page is marked sensitive, so each action on it asks again. The page is in the window behind this one.</div>}
      {details.evidence && <EvidenceView evidence={details.evidence} />}
    </Prompt>
  );
};

const container = document.getElementById('root');
if (container)
  createRoot(container).render(<ApproveApp />);

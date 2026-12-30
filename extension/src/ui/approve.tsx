/**
 * localbrowser addition. Not part of upstream.
 *
 * The approval prompt: one tool call that the policy of the gateway does not allow by itself.
 */

import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button, PageHeader } from './tabItem';
import * as icons from './icons';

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
  matches: 'What happened matches the description.',
  differs: 'What happened does not match the description.',
  unclear: 'Not enough to compare.',
};

// How the page differs from before the client touched it, compared by the gateway.
const ChangesView: React.FC<{ evidence: Evidence }> = ({ evidence: { trail, analysis } }) => (
  <>
    {trail && (
      <div>
        <div className='evidence-title'>What changed on the page, compared by the gateway</div>
        {trail.changes ? (
          <>
            <table className='evidence-table changes'><tbody>{trail.changes.changes.map((change, index) => <ChangeRow key={index} change={change} />)}</tbody></table>
            <div className='muted'>
              {trail.changes.changes.length === 0 && 'No field was changed. '}
              {trail.changes.unchanged} {trail.changes.changes.length ? 'other ' : ''}field{trail.changes.unchanged === 1 ? '' : 's'} unchanged.
              {trail.changes.incomplete && ' Some fields could not be compared.'} Only form fields are compared.
            </div>
          </>
        ) : <div className='muted'>Not known: no action has been taken on this page yet, or it could not be read.</div>}
      </div>
    )}
    {analysis && (
      <div>
        <div className='evidence-title'>Second opinion from {analysis.model} (advice, can be wrong)</div>
        {analysis.verdict
          ? <div className={`analysis analysis-${analysis.verdict}`}>{VERDICTS[analysis.verdict]}<ul className='evidence-reasons'>{analysis.notes?.map((note, index) => <li key={index}>{note}</li>)}</ul></div>
          : <div className='muted'>Not available: {analysis.unavailable}.</div>}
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
  const form = facts?.form;
  const extra = form ? [form.more ? `${form.more} more` : '', form.hidden ? `${form.hidden} hidden` : ''].filter(Boolean).join(', ') : '';
  return (
    <div className='evidence'>
      {evidence.claim && (
        <div>
          <div className='evidence-title'>How the client describes the target (not checked)</div>
          <div className='evidence-claim'>{evidence.claim}</div>
        </div>
      )}
      <ChangesView evidence={evidence} />
      {evidence.reasons.length > 0 && (
        <div>
          <div className='evidence-title'>Why you are asked</div>
          <ul className='evidence-reasons'>{evidence.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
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
  if (details === null) {
    return (
      <div className='page'>
        <PageHeader />
        <div className='card'><div className='status-banner empty'>This request is no longer waiting. You can close this window.</div></div>
      </div>
    );
  }
  const who = WHO[details.role] ?? 'A client';
  const facts = details.evidence?.facts;
  const what = facts ? `${facts.verb}${facts.label ? ` “${facts.label}”` : ''}` : '';
  if (details.kind === 'review') {
    return (
      <div className='page'>
        <PageHeader />
        <div className='card'>
          <div className='card-body'>
            <div className='warning-banner'>
              {icons.alert()}
              {facts
                ? <div>{who} is about to <strong>{what}</strong> in the session “{details.sessionName}” on <strong>{details.site}</strong>. It is held until you answer. The page is in the window behind this one.</div>
                : <div>{who} asks you to review a change in the session “{details.sessionName}” on <strong>{details.site}</strong> before it goes ahead. The page is in the window behind this one.</div>}
            </div>
            {details.summary && <div className='review-summary' style={{ whiteSpace: 'pre-wrap' }}>{details.summary}</div>}
            {details.evidence && <EvidenceView evidence={details.evidence} />}
            <textarea className='review-note' style={{ width: '100%', boxSizing: 'border-box' }} rows={3} placeholder='Optional note back to the agent' value={note} onChange={event => setNote(event.target.value)} />
            {secondsLeft !== undefined && <div className='muted'>Rejected automatically in {secondsLeft}s.</div>}
          </div>
          <div className={details.evidence ? 'card-footer sticky-footer' : 'card-footer'}>
            <Button variant='default' onClick={() => answer('deny')}>Reject</Button>
            <Button variant='primary' onClick={() => answer('once')}>Approve</Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className='page'>
      <PageHeader />
      <div className='card'>
        <div className='card-body'>
          <div className='warning-banner'>
            {icons.alert()}
            <div>
              {who} wants to use <strong>{details.tool}</strong> on <strong>{details.site}</strong> in
              the session “{details.sessionName}”.
            </div>
          </div>
          <div className='muted' style={{ wordBreak: 'break-all' }}>{details.url}</div>
          {!details.allowSession && <div className='muted'>This page is marked sensitive, so each action on it asks again. The page is in the window behind this one.</div>}
          {details.evidence && <EvidenceView evidence={details.evidence} />}
          {secondsLeft !== undefined && <div className='muted'>Denied automatically in {secondsLeft}s.</div>}
        </div>
        <div className='card-footer'>
          <Button variant='default' onClick={() => answer('deny')}>Deny</Button>
          <Button variant='default' onClick={() => answer('once')}>Allow once</Button>
          {details.allowSession && <Button variant='primary' onClick={() => answer('session')}>Allow {details.site} for this session</Button>}
        </div>
      </div>
      <div className='card'>
        <div className='card-footer'>
          <div className='muted'>Detach every session and deny everything that is waiting.</div>
          <Button variant='default' onClick={stopAll}>Stop all sessions</Button>
        </div>
      </div>
    </div>
  );
};

const container = document.getElementById('root');
if (container)
  createRoot(container).render(<ApproveApp />);

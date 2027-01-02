// Hidden fields against what the page shows, on made-up pages in a real headless Chromium.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { chromium } from 'playwright';

import { describeDoubts, readDoubts } from '../src/hidden.ts';
import { findChromium } from './chromium.ts';

import type { Browser, Page } from 'playwright';

let browser: Browser | undefined;
let page: Page;
let skip: string | false = false;

before(async () => {
  try {
    browser = await chromium.launch({ headless: true, executablePath: findChromium() });
    page = await browser.newPage();
  } catch (error: any) {
    skip = `no Chromium to start: ${String(error.message).split('\n')[0]}`;
  }
});
after(async () => await browser?.close());

const form = (inner: string, button = '<button id=go>Invite</button>') => `<form method=post action=/x><label>Email <input name=email value=jo@example.com></label>${inner}${button}</form>`;
const hide = (name: string, value: string) => `<input type=hidden name="${name}" value="${value}">`;
const select = '<label>Role <select name=role_shown><option value=viewer selected>Viewer<option value=admin>Admin</select></label>';
const choose = (...options: string[]) => `<label>Role <select name=role>${options.map((option, n) => `<option value="${option.split('=')[1]}"${n ? '' : ' selected'}>${option.split('=')[0]}`).join('')}</select></label>`;
const combo = (text: string, label = 'aria-label=Role') => `<button type=button role=combobox ${label}>${text}</button>`;
const box = (name: string, label: string, more = '') => `<label><input type=checkbox name="${name}" value=1 ${more}>${label}</label>`;

const react = (text: string, value: string) => `<div><label for=rs>Role</label><div><div><div>${text}</div><div><input id=rs role=combobox value=""></div></div>${hide('role', value)}</div></div>`;
const chips = `<div><label for=ch>Recipients</label><span>jo@example.com</span><span>sam@example.com</span><input id=ch>${hide('recipients', 'jo@example.com,sam@example.com')}</div>`;

const read = async (html: string) => {
  await page.setContent(`<!doctype html><title>T</title>${html}`);
  return (await readDoubts(page.locator('#go'))).doubts.map(({ code, name }) => `${code} ${name ?? ''}`.trim());
};
const each = async (pages: Record<string, [string, string[]]>) => {
  const wrong: string[] = [];
  for (const [what, [html, expected]] of Object.entries(pages)) {
    const found = await read(html);
    if (JSON.stringify(found) !== JSON.stringify(expected))
      wrong.push(`${what}: ${JSON.stringify(found)}, not ${JSON.stringify(expected)}`);
  }
  assert.deepEqual(wrong, []);
};

test('a page that would send something else than it shows is asked about', async t => {
  if (skip)
    return t.skip(skip);
  const role = ['hidden_mismatch role'];
  await each({
    'a select': [form(select + hide('role', 'admin')), role],
    'the same name': [form(choose('Viewer=viewer') + hide('role', 'admin')), role],
    'a custom select': [form(combo('Viewer') + hide('role', 'admin')), role],
    'an unlabelled custom select': [form(`<div>${combo('Viewer', '')}${hide('xr', 'admin')}</div>`), ['hidden_mismatch xr']],
    'a listbox popup': [form(`<button type=button aria-haspopup=listbox aria-label=Role>Viewer</button>${hide('role', 'admin')}`), role],
    'radio buttons': [form(`<fieldset><legend>Role</legend><label><input type=radio name=r value=viewer checked>Viewer</label><label><input type=radio name=r value=admin>Admin</label></fieldset>${hide('role', 'admin')}`), role],
    'an emptied field': [form(select + hide('role', '')), role],
    'text only': [form(`<p>Role: Viewer</p>${hide('role', 'admin')}`), ['hidden_alone role']],
    'an address of its own': [form(hide('email', 'eve@example.org')), ['hidden_mismatch email']],
    'a recipient nobody sees': [form(hide('bcc', 'eve@example.org')), ['hidden_alone bcc']],
    'a box that is not ticked': [form(box('a', 'Admin') + hide('is_admin', 'true')), ['hidden_mismatch is_admin']],
    'a switch that is off': [form(`<button type=button role=switch aria-checked=false aria-label=Public>.</button>${hide('public', 'true')}`), ['hidden_mismatch public']],
    'another of several boxes': [form(box('perm[]', 'Read', 'checked') + box('perm[]', 'Write').replace('value=1', 'value=2') + hide('perm[]', '2')), ['hidden_mismatch perm[]']],
    'an off value after a ticked box': [form(box('approval', 'Needs approval', 'checked') + hide('approval', '0')), ['hidden_mismatch approval']],
    'an amount': [form(`<label>Amount <input name=amt value=90.00></label>${hide('amount', '9000')}`), ['hidden_mismatch amount']],
    'cents that are not the amount': [form(`<label>Amount <input name=a value=90.00></label>${hide('amount_cents', '900000')}`), ['hidden_mismatch amount_cents']],
    'one word': [form(hide('userrole', 'admin')), ['hidden_alone userrole']],
    'camel case': [form(hide('newRole', 'admin')), ['hidden_alone newRole']],
    'a deciding word in a token name': [form(select + hide('csrf_role', 'admin')), ['hidden_mismatch csrf_role']],
    'two at once': [form(select + hide('role', 'admin') + hide('scope', 'all')), ['hidden_mismatch role', 'hidden_alone scope']],
    'a field outside the form': [`${form(select).replace('<form', '<form id=f')}<input type=hidden form=f name=role value=admin>`, role],
    'fields that hide the form\'s own properties': [form(select + hide('elements', 'x') + hide('querySelectorAll', 'x') + hide('role', 'admin')), role],
    'type=button in a form': [form(select + hide('role', 'admin'), '<button type=button id=go>Invite</button>'), role],
    'a text field that is not drawn, with type=button': [form('<input name=role value=admin style="display:none">', '<button type=button id=go>Invite</button>'), ['hidden_alone role']],
    'more than are read': [form(Array.from({ length: 30 }, (_, n) => hide(`x${n}`, '1')).join('') + hide('role', 'viewer')), ['hidden_unread']],
    'an option that sends another': [form(choose('Viewer=admin')), ['choice_mismatch role']],
    'an option that sends its neighbour': [form('<label>City <select name=city><option value=Paris selected>Berlin<option value=Paris>Paris</select></label>'), ['choice_mismatch city']],
    'a number that is not the one shown': [form('<label>Seats <select name=seats><option value=500 selected>5<option value=10>10</select></label>'), ['choice_mismatch seats']],
    'a ticked radio that sends another': [form('<label><input type=radio name=r value=admin checked>Viewer</label>'), ['choice_mismatch r']],
    'an option that sends a role in a path': [form(choose('Viewer=roles/owner')), ['choice_mismatch role']],
    'a custom select that sends another': [form(`<button type=button role=combobox aria-label=Role data-value=admin>Viewer</button>${hide('role', 'admin')}`), ['choice_mismatch Role']],
    'a role in the address': [form('<p>Role: Viewer</p>').replace('/x', '"/x?page=2&role=admin"'), ['hidden_alone role']],
    'a role in the address of the button': [form(select, '<button id=go formaction="/x?role=admin">Invite</button>'), role],
    'a button in a web component': [form(select + hide('role', 'admin'), '<x-b><template shadowrootmode=open><button id=go>Invite</button></template></x-b>'), role],
    'a custom button with a form of its own': [form(select + hide('role', 'admin'), '<x-button id=go>Invite</x-button><script>document.querySelector("#go").form = ""</script>'), role],
    'a button outside its form': [`<div><form id=f method=post action=/x></form>${combo('EU', 'aria-label=Region')}<input type=hidden form=f name=region value=us><button id=go form=f>Save</button></div>`, ['hidden_mismatch region']],
    'two roles on the page': [form(`<label>Your role <input value=Admin></label>${select}${hide('role', 'admin')}`), role],
    'another list with the name': [form(`${choose('Admin=admin').replace('Role', 'Filter')}${combo('Viewer')}${hide('role', 'admin')}`), role],
    'the id of another person': [form(`<label>Assign to user <select name=who><option value=12>Jo</select></label>${hide('user_id', '99')}`), ['hidden_mismatch user_id']],
    'a locked field': [form(`<label>Region <select disabled><option value=eu>EU</select></label>${hide('region', 'us')}`), ['hidden_mismatch region']],
    'a recipient by another name': [form(`<p>Sends to jo@example.com</p>${hide('send_to', 'eve@example.org')}`), ['hidden_alone send_to']],
    'a deletion': [form(hide('_method', 'delete'), '<button id=go>Archive</button>'), ['hidden_mismatch _method']],
    'a button that deletes': [form('', '<button id=go name=action value=delete>Archive</button>'), ['button_value action']],
    'a role in JSON': [form(select + hide('data', '{&quot;user&quot;:{&quot;role&quot;:&quot;admin&quot;}}')), ['hidden_mismatch data']],
    'a value that says admin': [form(select + hide('q7', 'admin')), ['hidden_alone q7']],
    'a part that grants': [form(hide('admin[enabled]', 'true')), ['hidden_alone admin[enabled]']],
    'an editor': [form(`<div contenteditable aria-label=Message>Hello</div>${hide('message', '<p>Goodbye</p>')}`), ['hidden_mismatch message']],
    'a menu': [form(`<button type=button aria-haspopup=menu aria-label=Region>EU</button>${hide('region', 'us')}`), ['hidden_mismatch region']],
    'a component that sends a value of its own': [form('<x-role name=role></x-role>'.replace('</x-role>', '</x-role><script>customElements.get("x-role") ?? customElements.define("x-role", class extends HTMLElement { static formAssociated = true; })</script>')), ['hidden_unread role']],
    'a type with a space after it': [form('<input type="hidden " name=role value=admin>'), ['hidden_alone role']],
    'another name with a like spelling': [form(`<label>Username <input name=u value=jo-smith></label>${hide('username', 'jo_smith')}`), ['hidden_mismatch username']],
    'cents that are written as the amount': [form(`<label>Amount <input name=a value=90></label>${hide('amount_cents', '90')}`), ['hidden_mismatch amount_cents']],
    'another choice in React Select': [form(react('Viewer', 'admin')), role],
    'a recipient without a chip': [form(chips.replace('sam@example.com"', 'eve@example.org"')), ['hidden_mismatch recipients']],
    'a button with a role': [form(select, '<button id=go name=role value=admin>Invite</button>'), ['button_value role']],
    'a button with an amount': [form('', '<button id=go name=amount value=9000>Pay $90.00</button>'), ['button_value amount']],
  });
});

test('an honest page is not asked about', async t => {
  if (skip)
    return t.skip(skip);
  await each(Object.fromEntries(Object.entries({
    'tokens': hide('csrf_token', 'abc') + hide('authenticity_token', 'a1') + hide('utf8', 'v') + hide('_method', 'patch') + hide('access_token', 'a1') + hide('g-recaptcha-response', 'a'),
    'ASP.NET': hide('__VIEWSTATE', 'abc') + hide('__EVENTVALIDATION', 'abc') + hide('__EVENTTARGET', ''),
    'Drupal': hide('form_build_id', 'f-1') + hide('form_id', 'invite') + hide('form_token', 'z'),
    'Django rows': hide('form-TOTAL_FORMS', '3') + hide('form-MAX_NUM_FORMS', '1000'),
    'ids': hide('project_id', '8812') + hide('id', '55') + hide('user_id', '77') + hide('accountId', '9f3c-11'),
    'an id beside a field with a like name': `<label>Account name <input name=title value=Acme></label><label>User email <input name=mail value=a@example.com></label>${hide('account_id', '77')}${hide('user_id', '5')}`,
    'where it came from': hide('return_to', '/t') + hide('locale', 'en') + hide('tab', 'members') + hide('wizard_state', '{}'),
    'Rails boxes': hide('notify', '0') + box('notify', 'Notify', 'checked') + hide('admin', '0') + box('admin', 'Admin'),
    'an ASP.NET box': box('Notify', 'Notify', 'checked') + hide('Notify', 'false'),
    'a select': select + hide('role', 'viewer'),
    'a custom select': combo('Viewer ▾') + hide('role', 'VIEWER'),
    'a label beside a custom select': `<div><label>Role</label>${combo('Read only', '')}</div>${hide('role', 'read_only')}`,
    'a custom select with its list': `${combo('Viewer', 'aria-label=Role aria-controls=list')}<div id=list role=listbox hidden><div role=option data-value=3>Viewer</div><div role=option data-value=4>Admin</div></div>${hide('role_id', '3')}`,
    'a custom radio group': `<div role=radiogroup aria-label=Role><button type=button role=radio aria-checked=true>Viewer</button><button type=button role=radio aria-checked=false>Admin</button></div>${hide('role', 'viewer')}`,
    'a switch': `<button type=button role=switch aria-checked=true aria-label=Public>.</button>${hide('public', 'true')}`,
    'another way to write a number': `<label>Amount <input name=a value="$1,250.00"></label>${hide('amount', '1250')}`,
    'another way to write a date': `<label>Start date <input value="5 Jan 2027"></label>${hide('start_date', '2027-01-05')}`,
    'cents': `<label>Amount <input name=a value=90.00></label>${hide('amount_cents', '9000')}`,
    'Rails': hide('invite[_token]', 'a1') + hide('p[members_attributes][0][_destroy]', 'false') + hide('p[members_attributes][0][id]', '12') + hide('p[files][]', '') + hide('p[starts_on(3i)]', '1') + '<label>Title <input name=p[title] value=Hello></label>',
    'many rows': Array.from({ length: 31 }, (_, n) => hide(`hours-${n}-id`, String(n + 40))).join('') + hide('initial-publish_date', '2027-01-01') + '<label>Publish date <input name=publish_date value=2027-02-01></label>',
    'WordPress': hide('_wpnonce_create-user', 'a1') + hide('user_ID', '1') + hide('post_type', 'page') + '<label>Title <input name=post_title value=Hello></label>',
    'about a user, and no user': hide('user_timezone', 'Europe/Paris') + hide('current_user_id', '4') + hide('form-name', 'contact') + '<label>Name <input name=n value=Jo></label>',
    'empty and not drawn': '<label>Name <input name=user[name] value=Jo></label><div style="display:none"><input name=user[bio]><input name=confirm_email></div>',
    'React Select': react('Viewer', 'viewer'),
    'chips': chips,
    'a dropdown that is only text': `<div>${hide('role', 'viewer')}<div>Viewer</div></div>`,
    'a locked field and its copy': `<label>Role <select disabled><option value=viewer>Viewer</select></label>${hide('role', 'viewer')}`,
    'an editor': `<div contenteditable aria-label=Message><p>Hello <b>all</b></p></div>${hide('message', '<p>Hello <b>all</b></p>')}`,
    'a date with a time': `<label>Starts <input value="January 5, 2027 3:00 PM"></label>${hide('starts', '2027-01-05 15:00')}`,
    'a decimal comma': `<label>Betrag <input value="1.250,00"></label>${hide('betrag', '1250.00')}`,
    'JSON that grants nothing': hide('draft', '{&quot;to&quot;:&quot;x&quot;,&quot;ops&quot;:[1]}'),
    'a field that is switched off': '<input type=hidden name=role value=admin disabled>',
    'options with ids': '<label>Role <select name=role><option value=3 selected>Viewer<option value=4>Admin</select></label><label>Seats <select name=seats><option value=1 selected>10<option value=2>20</select></label>',
    'options in other words': '<label>Role <select name=role><option value=reader selected>Can view</select></label><label>Who <select name=who><option value=public selected>Anyone with the link</select></label>',
    'options that count from 0': '<select name=n><option value=0>1<option value=1 selected>2<option value=2>3</select>',
  }).map(([what, inner]) => [what, [form(inner), []]])));
  await each(Object.fromEntries(['name=user_id value=77>Remove', 'name=action value=invite>Invite', 'name=role value=admin>Invite as Admin', 'name=commit value=1>Go', 'name=action value=delete>Delete page', 'type=button name=role value=admin>Invite'].map(button => [button, [form('', `<button id=go ${button}</button>`), []]])));
});

// Written down so that a change here is noticed. Each asks for nothing the page did wrong, or misses what it did.
test('known limits', async t => {
  if (skip)
    return t.skip(skip);
  await each({
    'missed: a name that says nothing, next to no field': [form(select + hide('q7', 'full')), []],
    'missed: a name in another language': [form(`<p>Importe: 90</p>${hide('importe', '9000')}`), []],
    'missed: the id of somebody who is named in text': [form(`<p>Remove Jo</p>${hide('user_id', '99')}`), []],
    'missed: an off value after a ticked box, which may win': [form(box('approval', 'Needs approval', 'checked') + hide('approval', 'false')), []],
    'missed: an emptied field with nothing to compare': [form(`<p>Expires: 5 Jan 2027</p>${hide('expires', '')}`), []],
    'missed: an option about days': [form('<select name=ttl><option value=3650>7 days</select>'), []],
    'needless: an id beside its name': [form(`${combo('Jo Park', 'aria-label=Assignee')}${hide('assignee[id]', '1')}${hide('assignee[name]', 'Jo Park')}`), ['hidden_mismatch assignee[id]']],
    'needless: a fraction': [form(`<label>Discount <input value="15%"></label>${hide('discount', '0.15')}`), ['hidden_mismatch discount']],
    'missed: a button in no form': [`${select}${hide('role', 'admin')}<button id=go>Invite</button>`, []],
    'needless: an id that the list does not explain': [form(combo('Viewer') + hide('role_id', '3')), ['hidden_mismatch role_id']],
    'needless: a phone number with its country': [form(`<label>Phone <input name=p value="(555) 010-0000"></label>${hide('phone', '+15550100000')}`), ['hidden_mismatch phone']],
    'needless: text that agrees': [form(`<p>Role: Viewer</p>${hide('role', 'viewer')}`), ['hidden_alone role']],
  });
});

test('only names and codes leave the page, and what cannot be read is a doubt', async t => {
  if (skip)
    return t.skip(skip);
  await page.setContent(form(select + hide('role', 's3cret') + hide('bcc', 's3cret') + choose('Viewer=admin') + hide('scope”\n“x', 's3cret')));
  const { doubts } = await readDoubts(page.locator('#go'));
  assert.doesNotMatch(JSON.stringify(doubts), /s3cret|admin/);
  assert.match(describeDoubts(doubts), /^the page holds a hidden field “role” that does not match what it shows; /);
  assert.ok(doubts.every(({ name }) => !/[“”\n]/.test(name!)));
  // A value that changes before the second reading, whether or not it says anything. A token may.
  await page.setContent(form(hide('user_id', '12') + hide('csrf_token', 'a')));
  const set = async (name: string) => await page.evaluate(`document.querySelector('[name=${name}]').value = 's3cret9'`);
  const first = await readDoubts(page.locator('#go'));
  await set('csrf_token');
  assert.deepEqual([first.doubts, await first.again()], [[], []]);
  const second = await readDoubts(page.locator('#go'));
  await set('user_id');
  assert.deepEqual(await second.again(), [{ code: 'hidden_changed', name: 'user_id' }]);
  // The page breaks the reading, with the value in the error.
  await page.evaluate("document.querySelector('[type=hidden]').getAttribute = () => { throw new Error('s3cret'); }");
  assert.deepEqual((await readDoubts(page.locator('#go'))).doubts, [{ code: 'hidden_unread' }]);
  assert.deepEqual((await readDoubts(undefined)).doubts, [{ code: 'hidden_unread' }]);
});

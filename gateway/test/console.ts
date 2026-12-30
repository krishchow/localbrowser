// A stand-in for an admin console: a list of redirect URIs, and a Save button that no form
// surrounds and script handles. Nothing on it says "submit" to a program that looks for forms.
export const CONSOLE = `<!doctype html><title>Client</title><h1>Web client</h1>
<label>Name <input name="displayName" value="Shared client"></label>
<label>Client secret <input type="password" name="secret" value="s3cr3t-value"></label>
<h2>Authorized redirect URIs</h2><div id="uris"></div>
<button id="add">Add URI</button><button id="save">Save</button><button id="wipe">Delete</button>
<script>
  const row = value => {
    const div = document.createElement('div');
    const input = document.createElement('input');
    input.setAttribute('aria-label', 'URIs ' + (document.querySelectorAll('#uris input').length + 1));
    input.value = value;
    div.append(input);
    document.getElementById('uris').append(div);
  };
  ['https://auth.one.example/cb', 'https://auth.two.example/cb', 'https://auth.three.example/cb'].forEach(row);
  document.getElementById('add').onclick = () => row('');
  document.getElementById('save').onclick = async () => {
    await fetch('/save', { method: 'POST', body: JSON.stringify([...document.querySelectorAll('#uris input')].map(input => input.value)) });
    document.title = 'Saved';
  };
  document.getElementById('wipe').onclick = () => { if (confirm('Delete this client?')) document.title = 'Deleted'; };
</script>`;

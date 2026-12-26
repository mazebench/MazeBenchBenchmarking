import { codingMode, isPrimeDirect } from '../capabilities.mjs';
import { bindRunTab, selectRunTab } from './run-tabs.mjs';

const size = bytes => bytes < 1024 ? bytes + ' B' : bytes < 1048576
  ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB';
const join = (folder, name) => folder ? folder + '/' + name : name;
const icon = folder => folder
  ? '<path d="M3 7V5a2 2 0 0 1 2-2h5l3 4h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 0h10"/>'
  : '<path d="M6 3h8l5 5v13H6zM14 3v6h5M9 13h7m-7 4h5"/>';
function button(label, action) {
  const item = document.createElement('button');
  item.type = 'button';
  item.textContent = label;
  item.addEventListener('click', action);
  return item;
}

// Build the extra tab in the live UI, leaving the signed HTML shell intact.
export function createRunFiles(id, api, elements) {
  document.querySelector('.run-tabs').insertAdjacentHTML('beforeend',
    '<button id="tab-files" type="button" role="tab" data-run-tab="files" aria-controls="view-files" aria-selected="false" tabindex="-1" hidden>Files</button>');
  const tab = document.getElementById('tab-files');
  bindRunTab(tab);
  const panel = document.createElement('section');
  panel.id = 'view-files';
  panel.hidden = true;
  panel.dataset.runPanel = 'files';
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tab.id);
  panel.innerHTML = `<article class="panel run-files">
    <header class="panel-heading"><nav aria-label="File path"></nav>
      <span role="status"></span><button type="button">Refresh</button></header>
    <div class="files-body">
      <div class="files-sidebar"><div class="files-items"></div><div class="files-pages"></div></div>
      <section class="files-reader" aria-label="File preview">
        <header><strong>Preview</strong><span></span></header>
        <pre tabindex="0"></pre><button type="button" hidden>Load more</button>
      </section>
    </div></article>`;
  document.getElementById('view-activity').after(panel);
  const find = selector => panel.querySelector(selector);
  const path = find('nav'), list = find('.files-items'), pages = find('.files-pages');
  const status = find('[role="status"]'), reload = find('.panel-heading button');
  const title = find('strong'), meta = find('.files-reader span'), preview = find('pre'), more = find('.files-reader button');
  const fetchFiles = params => api('/api/benchmark/v1/runs/' + encodeURIComponent(id) + '/files?' + new URLSearchParams(params));
  let mode, folder = '', offset = 0, next = null, selection, signature, loading = false;
  let listRequest = 0, fileRequest = 0;

  function placeholder(message) {
    ++fileRequest;
    selection = null;
    title.textContent = 'Preview';
    meta.textContent = '';
    more.hidden = true;
    preview.classList.add('empty');
    preview.textContent = message;
  }

  async function openFile(entry, start = 0) {
    const request = ++fileRequest;
    selection = entry;
    for (const row of list.children) row.setAttribute('aria-pressed', String(row.dataset.name === entry.name));
    if (!start) {
      title.textContent = entry.name;
      meta.textContent = size(entry.bytes);
      preview.textContent = 'Loading…';
      preview.scrollTop = 0;
    }
    more.hidden = true;
    try {
      const value = await fetchFiles({ file: join(folder, entry.name), offset: start });
      if (request !== fileRequest) return;
      if (start && value.modified !== entry.modified) return openFile({ ...entry, modified: value.modified });
      meta.textContent = size(value.bytes);
      preview.classList.toggle('empty', Boolean(value.binary || !value.bytes));
      if (value.binary) preview.textContent = 'Binary file. Text preview unavailable.';
      else if (!start) preview.textContent = value.text || 'Empty file';
      else preview.append(value.text);
      next = value.next;
      more.hidden = !next;
    } catch (error) {
      if (request === fileRequest) placeholder(error.message);
    }
  }

  function navigate(target, page = 0) {
    folder = target;
    offset = page;
    signature = null;
    list.replaceChildren();
    pages.replaceChildren();
    placeholder('Loading…');
    path.replaceChildren(button(mode === 'notes' ? 'notebook' : 'workspace', () => navigate('')));
    let prefix = '';
    for (const part of folder ? folder.split('/') : []) {
      prefix = join(prefix, part);
      const destination = prefix;
      path.append(' / ', button(part, () => navigate(destination)));
    }
    void refresh(true);
  }

  function renderList(value) {
    const rows = value.entries.map(entry => {
      const row = button('', () => entry.folder ? navigate(join(folder, entry.name)) : openFile(entry));
      row.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + icon(entry.folder) + '</svg><span></span><small></small>';
      row.querySelector('span').textContent = entry.name;
      row.querySelector('small').textContent = entry.folder ? '›' : size(entry.bytes);
      row.title = entry.name;
      row.dataset.name = entry.name;
      if (!entry.folder) row.setAttribute('aria-pressed', String(entry.name === selection?.name));
      return row;
    });
    list.replaceChildren(...rows);
    pages.replaceChildren();
    if (offset) pages.append(button('Previous', () => navigate(folder, value.previous)));
    if (value.next) pages.append(button('Next', () => navigate(folder, value.next)));
    const files = value.entries.filter(entry => !entry.folder);
    const selected = files.find(entry => entry.name === selection?.name);
    if (selected && selected.modified === selection.modified && selected.bytes === selection.bytes) return;
    if (files.length) return openFile(selected || files[0]);
    placeholder(rows.length ? 'Choose a folder to browse its files.' : mode === 'notes'
      ? 'No notes yet. Notes will appear here as the agent writes them.' : 'This folder is empty.');
  }

  async function refresh(force = false) {
    if (tab.hidden || (loading && !force)) return;
    const request = ++listRequest;
    loading = reload.disabled = true;
    if (!path.children.length) path.append(button(mode === 'notes' ? 'notebook' : 'workspace', () => navigate('')));
    if (!signature) status.textContent = 'Loading…';
    try {
      const value = await fetchFiles({ folder, offset });
      if (request !== listRequest) return;
      status.textContent = value.total + (value.total === 1 ? ' item' : ' items') + ' · Read only';
      const key = JSON.stringify(value);
      if (key !== signature || force || (!selection && value.entries.some(entry => !entry.folder))) {
        signature = key;
        renderList(value);
      }
    } catch (error) {
      if (request === listRequest) status.textContent = error.message;
    } finally {
      if (request === listRequest) loading = reload.disabled = false;
    }
  }

  more.addEventListener('click', () => openFile(selection, next));
  reload.addEventListener('click', () => refresh(true));
  function update(run) {
    const remote = run.provider === 'prime-agent' && !isPrimeDirect(run) && !run.tool_mode;
    const current = remote ? 'remote' : codingMode(run);
    elements['isolation-status'].textContent = !run.capability_boundary_verified ? 'legacy · not validated'
      : remote ? 'Remote VM · framework-only network' : current === 'notes' ? 'Text only'
      : current === 'off' ? 'maze tools · checked' : run.isolation?.verified ? 'OS isolation · checked' : 'isolation pending';
    if (mode === current) return;
    mode = current;
    const notes = mode === 'notes';
    tab.hidden = !['notes', 'python', 'any'].includes(mode);
    tab.textContent = notes ? 'Notebook' : 'Files';
    elements['workspace-title'].textContent = { notes: 'Notebook', python: 'Python workspace',
      any: 'Any-language workspace', off: 'No Tools', remote: 'Prime workspace' }[mode];
    const shortcuts = elements['workspace-files'];
    shortcuts.previousElementSibling.textContent = notes ? 'Notes' : 'Workspace files';
    if (tab.hidden) {
      shortcuts.textContent = remote ? 'Files stay inside the remote Prime sandbox and are not mirrored here.' : 'This condition has no writable workspace.';
    } else {
      shortcuts.replaceChildren(button(notes ? 'Open notebook' : 'Browse files', () => {
        selectRunTab('files');
        tab.focus();
      }));
      if (location.hash === '#files') selectRunTab('files');
    }
  }
  return { update, refresh };
}

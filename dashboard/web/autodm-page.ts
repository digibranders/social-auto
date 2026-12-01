/** Instagram Auto-DM rules panel for a single client. */
import type { ClientSummary } from './clients.ts';
import { button, h, statusMark } from './ui.ts';

interface AutoDmRuleView {
  id: string;
  brand: string;
  keyword: string;
  message: string;
  mediaId?: string;
  commentReply?: string;
  requireFollow?: boolean;
  /** A file sent with the words (a PDF or a picture); its address goes in the DM. */
  file?: { name: string; kind: 'pdf' | 'jpg' | 'png'; bytes: number };
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface RecentPostView {
  id: string;
  caption: string;
  timestamp: string;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init });
  if (response.status === 401) {
    location.replace('/login');
    throw new Error('Not signed in');
  }
  const body = (await response.json().catch(() => null)) as (T & { error?: unknown }) | null;
  if (!response.ok) {
    throw new Error(typeof body?.error === 'string' ? body.error : `Request failed (${response.status})`);
  }
  return (body ?? {}) as T;
}

/** The most a file may be: the same 8 MB the publisher takes, checked here first so a big file is refused before it is sent. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const sizeText = (bytes: number): string => (bytes >= 1024 * 1024 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** Why a chosen file cannot be sent, or null when it can: the publisher judges what it really is, this only catches the plain mistakes early. */
export function fileProblem(file: { name: string; size: number }): string | null {
  if (file.size === 0) return 'That file is empty.';
  if (file.size > MAX_FILE_BYTES) return `That file is ${sizeText(file.size)}; the most is 8 MB.`;
  if (!/\.(pdf|jpe?g|png)$/i.test(file.name)) return 'The file must be a PDF, a JPG or a PNG.';
  return null;
}

/** Sends a file for a rule; the answer replaces any earlier file of the rule. */
async function uploadRuleFile(ruleId: string, file: File): Promise<void> {
  const problem = fileProblem(file);
  if (problem) throw new Error(problem);
  const response = await fetch(`/api/autodm-file?id=${encodeURIComponent(ruleId)}&name=${encodeURIComponent(file.name)}`, { method: 'PUT', credentials: 'same-origin', body: file });
  if (response.status === 401) {
    location.replace('/login');
    throw new Error('Not signed in');
  }
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : `The file could not be sent (${response.status})`);
}

/** One labelled field: the name above, the control, and an optional line of help under it. */
function field(name: string, control: HTMLElement, hint?: string): HTMLElement {
  return h('label', { class: 'autodm-field' }, h('span', { class: 'field-name' }, name), control, hint ? h('span', { class: 'field-hint' }, hint) : null);
}

function group(title: string, ...children: Array<HTMLElement | null>): HTMLElement {
  return h('section', { class: 'autodm-group' }, h('h3', {}, title), ...children);
}

function shortPostLabel(post: RecentPostView): string {
  const day = post.timestamp ? post.timestamp.slice(0, 10) : '';
  const firstLine = post.caption.split('\n')[0]?.trim() ?? '';
  const preview = firstLine.length > 55 ? `${firstLine.slice(0, 52)}...` : firstLine || '(No caption)';
  return day ? `${day} · ${preview}` : preview;
}

export function autoDmPanel(client: ClientSummary): HTMLElement {
  const igChannel = client.channels.find((c) => c.platform === 'instagram');
  const statusEl = h('p', { class: 'muted' });
  const listEl = h('div', { class: 'post-list' }, h('p', { class: 'muted' }, 'Loading Auto-DM rules…'));
  let recentPosts: RecentPostView[] = [];

  const keywordInput = h('input', {
    class: 'link-field',
    type: 'text',
    placeholder: 'e.g. LINK, PRICE, INFO',
    maxlength: '120',
    'aria-label': 'Trigger keywords',
  }) as HTMLInputElement;

  const fileInput = h('input', {
    class: 'link-field',
    type: 'file',
    accept: '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png',
    'aria-label': 'File to send with the DM',
  }) as HTMLInputElement;

  const scopeSelect = h(
    'select',
    { class: 'link-field', 'aria-label': 'Apply rule to' },
    h('option', { value: 'all' }, 'All posts & reels'),
    h('option', { value: 'post' }, 'Specific post / reel only'),
  ) as HTMLSelectElement;

  const postPicker = h(
    'select',
    { class: 'link-field', 'aria-label': 'Pick recent Instagram post or reel' },
    h('option', { value: '' }, 'Loading recent Instagram posts…'),
  ) as HTMLSelectElement;

  const mediaIdInput = h('input', {
    class: 'link-field',
    type: 'text',
    placeholder: 'Or paste numeric Instagram Media ID (e.g. 18012345678901234)',
    'aria-label': 'Specific post ID',
  }) as HTMLInputElement;

  const postPickerBox = h(
    'div',
    { class: 'autodm-sub', hidden: '' },
    field('Choose a recent post or reel', postPicker),
    field('Or paste its Media ID', mediaIdInput),
  );

  postPicker.addEventListener('change', () => {
    if (postPicker.value) mediaIdInput.value = postPicker.value;
  });

  scopeSelect.addEventListener('change', () => {
    const isPost = scopeSelect.value === 'post';
    postPickerBox.hidden = !isPost;
    if (!isPost) {
      postPicker.value = '';
      mediaIdInput.value = '';
    }
  });

  const messageInput = h('textarea', {
    class: 'link-field',
    rows: '3',
    placeholder: 'DM text + link to send automatically (e.g. Here is the link: https://...)',
    maxlength: '1000',
    'aria-label': 'DM message',
  }) as HTMLTextAreaElement;

  const commentReplyInput = h('input', {
    class: 'link-field',
    type: 'text',
    placeholder: 'Optional public reply under the comment (e.g. Sent you a DM! 📩)',
    maxlength: '300',
    'aria-label': 'Public comment reply',
  }) as HTMLInputElement;

  const requireFollowInput = h('input', {
    type: 'checkbox',
    'aria-label': 'Require follow before sending link',
  }) as HTMLInputElement;

  const setStatus = (text: string, isError = false): void => {
    statusEl.textContent = text;
    statusEl.classList.toggle('bad-text', isError);
    statusEl.classList.toggle('muted', !isError);
  };

  const renderPostPicker = (posts: RecentPostView[], postsError?: string): void => {
    recentPosts = posts;
    if (posts.length === 0) {
      postPicker.replaceChildren(
        h('option', { value: '' }, postsError ? 'Could not load recent posts — paste Media ID below' : 'No recent Instagram posts found — paste Media ID below'),
      );
      return;
    }
    postPicker.replaceChildren(
      h('option', { value: '' }, 'Select a recent post / reel…'),
      ...posts.map((post) => h('option', { value: post.id }, shortPostLabel(post))),
    );
  };

  const postScopeText = (mediaId: string | undefined): string => {
    if (!mediaId) return ' · All posts';
    const match = recentPosts.find((p) => p.id === mediaId);
    return match ? ` · Post: ${shortPostLabel(match)}` : ` · Post ${mediaId}`;
  };

  const renderRules = (rules: AutoDmRuleView[]): void => {
    if (rules.length === 0) {
      listEl.replaceChildren(h('p', { class: 'empty' }, 'No Auto-DM rules yet. Add one above to reply to Instagram comments automatically.'));
      return;
    }
    listEl.replaceChildren(
      ...rules.map((rule) => {
        const toggleBtn = button(rule.enabled ? 'Pause' : 'Enable', 'btn', () => {
          toggleBtn.disabled = true;
          void apiJson(`/api/autodm`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: rule.id, enabled: !rule.enabled }),
          })
            .then(() => refresh(false))
            .catch((err) => {
              setStatus(err instanceof Error ? err.message : String(err), true);
              toggleBtn.disabled = false;
            });
        });

        const deleteBtn = button('Delete', 'btn btn-quiet btn-danger', () => {
          deleteBtn.disabled = true;
          void apiJson(`/api/autodm?id=${encodeURIComponent(rule.id)}`, { method: 'DELETE' })
            .then(() => refresh(false))
            .catch((err) => {
              setStatus(err instanceof Error ? err.message : String(err), true);
              deleteBtn.disabled = false;
            });
        });

        // A file for the rule: chosen here, it is sent to the publisher at once and replaces the earlier one.
        const replaceInput = h('input', { type: 'file', accept: '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png', hidden: '', 'aria-label': `File for the rule ${rule.keyword}` }) as HTMLInputElement;
        replaceInput.addEventListener('change', () => {
          const chosen = replaceInput.files?.[0];
          if (!chosen) return;
          setStatus('Sending the file…');
          void uploadRuleFile(rule.id, chosen)
            .then(() => {
              setStatus('File attached.');
              return refresh(false);
            })
            .catch((err) => setStatus(err instanceof Error ? err.message : String(err), true))
            .finally(() => {
              replaceInput.value = '';
            });
        });
        const fileBtn = button(rule.file ? 'Replace file' : 'Attach file', 'btn', () => replaceInput.click());
        const makeRemoveFileBtn = (): HTMLElement => {
          const remove = button('Remove file', 'btn btn-quiet', () => {
            remove.disabled = true;
            void apiJson(`/api/autodm-file?id=${encodeURIComponent(rule.id)}`, { method: 'DELETE' })
              .then(() => refresh(false))
              .catch((err) => {
                setStatus(err instanceof Error ? err.message : String(err), true);
                remove.disabled = false;
              });
          });
          return remove;
        };
        const removeFileBtn = rule.file ? makeRemoveFileBtn() : null;

        return h(
          'div',
          { class: 'autodm-rule' },
          h(
            'div',
            { class: 'channel-meta' },
            h('b', {}, `Keyword: ${rule.keyword}`, postScopeText(rule.mediaId), rule.requireFollow ? ' · Follow-gated' : ''),
            h('span', {}, rule.message),
            rule.file ? h('span', { class: 'muted' }, `File: ${rule.file.name} (${sizeText(rule.file.bytes)}), its link is sent in the DM`) : null,
            rule.commentReply ? h('span', { class: 'muted' }, `Comment reply: "${rule.commentReply}"`) : null,
            h('span', { class: 'status-line muted' }, statusMark(rule.enabled), rule.enabled ? 'Active' : 'Paused'),
          ),
          h('div', { class: 'actions' }, toggleBtn, fileBtn, removeFileBtn, replaceInput, deleteBtn),
        );
      }),
    );
  };

  const refresh = async (includePosts = true): Promise<void> => {
    try {
      const qs = `brand=${encodeURIComponent(client.brand)}${includePosts ? '&posts=1' : ''}`;
      const data = await apiJson<{ rules: AutoDmRuleView[]; posts?: RecentPostView[]; postsError?: string }>(`/api/autodm?${qs}`);
      if (includePosts) renderPostPicker(data.posts ?? [], data.postsError);
      renderRules(data.rules ?? []);
    } catch (err) {
      listEl.replaceChildren(h('p', { class: 'bad-text' }, err instanceof Error ? err.message : String(err)));
    }
  };

  const addBtn = button('Add Auto-DM rule', 'btn btn-primary', () => {
    const specificPostId = scopeSelect.value === 'post' ? mediaIdInput.value.trim() : '';
    if (scopeSelect.value === 'post' && !specificPostId) {
      setStatus('Please choose a post from the dropdown or enter a numeric Media ID.', true);
      return;
    }
    const chosenFile = fileInput.files?.[0] ?? null;
    const early = chosenFile ? fileProblem(chosenFile) : null;
    if (early) {
      setStatus(early, true);
      return;
    }
    addBtn.disabled = true;
    setStatus('Saving rule…');
    void apiJson<{ rule: { id: string } }>(`/api/autodm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brand: client.brand,
        keyword: keywordInput.value,
        message: messageInput.value,
        requireFollow: requireFollowInput.checked,
        ...(commentReplyInput.value.trim() ? { commentReply: commentReplyInput.value.trim() } : {}),
        ...(specificPostId ? { mediaId: specificPostId } : {}),
      }),
    })
      .then(async ({ rule }) => {
        // The rule is saved first; the file is sent for it next, and a file that cannot be attached is said so without losing the rule.
        let fileNote = '';
        if (chosenFile) {
          setStatus('Sending the file…');
          try {
            await uploadRuleFile(rule.id, chosenFile);
          } catch (err) {
            fileNote = ` The file could not be attached: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        keywordInput.value = '';
        fileInput.value = '';
        messageInput.value = '';
        commentReplyInput.value = '';
        scopeSelect.value = 'all';
        postPicker.value = '';
        mediaIdInput.value = '';
        postPickerBox.hidden = true;
        requireFollowInput.checked = false;
        setStatus(`Auto-DM rule saved.${fileNote}`, fileNote !== '');
        return refresh(false);
      })
      .catch((err) => {
        setStatus(err instanceof Error ? err.message : String(err), true);
      })
      .finally(() => {
        addBtn.disabled = false;
      });
  });

  void refresh(true);

  return h(
    'div',
    { class: 'panel-card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Instagram Auto-DM'), h('span', { class: 'muted' }, igChannel ? `Connected: @${igChannel.account ?? ''}` : 'Instagram not connected')),
    igChannel
      ? h('p', { class: 'muted' }, 'When someone comments a matching keyword on Instagram, they receive this DM automatically (requires the account to be connected with messaging permissions).')
      : h('p', { class: 'bad-text' }, 'Connect an Instagram Business or Creator account on the Channels tab before Auto-DM can send replies.'),
    h(
      'div',
      { class: 'autodm-form' },
      group('When it sends', field('Apply to', scopeSelect), postPickerBox, field('Trigger keywords', keywordInput, 'Separate several with commas. The rule fires when a comment contains one of them.')),
      group(
        'What it sends',
        field('Private message', messageInput, 'The text, and the link if you want to send one. Up to 1,000 characters.'),
        field('File (optional)', fileInput, 'A PDF, JPG or PNG up to 8 MB. Its link is added to the message.'),
        field('Public reply under the comment (optional)', commentReplyInput),
      ),
      h('label', { class: 'check-row' }, requireFollowInput, h('span', { class: 'option-text' }, h('b', {}, 'Ask them to follow first'), h('span', { class: 'muted' }, 'They get a button first, and the link is sent only after they follow your account.'))),
      h('div', { class: 'autodm-submit' }, addBtn, statusEl),
    ),
    h('h3', { class: 'autodm-rules-title' }, 'Your rules'),
    listEl,
  );
}

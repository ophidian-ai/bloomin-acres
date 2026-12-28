  (() => {
    // ── State ────────────────────────────────────────────────────────────────
    let sb = null;
    let allProducts = [];   // Stripe products
    let sections = [];      // { id?, title, items: [{ id?, stripe_product_id }] }
    let savedMenus = [];    // { id, title, sections, created_at }
    let loadedMenuId = null; // ID of the saved menu currently loaded in editor
    let dragState = null;   // { type: 'section'|'item', si, ii? }

    // ── Init ─────────────────────────────────────────────────────────────────
    async function init() {
      // Preview mode: admin.html?preview — shows dashboard without auth
      if (new URLSearchParams(window.location.search).has('preview')) {
        document.getElementById('dashboard').classList.add('visible');
        document.getElementById('topbar-user-email').textContent = 'preview@bloominacres.com';
        document.getElementById('account-email-display').textContent = 'preview@bloominacres.com';
        document.getElementById('account-avatar').textContent = 'P';
        await loadProducts(); // public Stripe catalogue — lets the card layout be reviewed without signing in
        return;
      }

      sb = await getSupabase();
      if (!sb) { alert('Cannot reach server or .env not configured.'); return; }

      // Initial check from localStorage — reliable and instant
      const { data: { session } } = await sb.auth.getSession();
      if (session) {
        enterDashboard(session.user);
      } else {
        showLogin();
      }

      // Only react to explicit sign-in / sign-out events — ignore TOKEN_REFRESHED etc.
      sb.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_IN' && session) {
          enterDashboard(session.user);
        } else if (event === 'SIGNED_OUT') {
          showLogin();
        }
      });
    }

    // ── Login ─────────────────────────────────────────────────────────────────
    function showLogin() {
      // All sign-in is handled by account.html
      window.location.href = 'account.html';
    }

    // ── Dashboard ─────────────────────────────────────────────────────────────
    async function enterDashboard(user) {
      // Verify user is an admin before showing dashboard
      const { data: adminRow } = await sb.from('admins').select('user_id').eq('user_id', user.id).maybeSingle();
      if (!adminRow) {
        await sb.auth.signOut();
        window.location.href = 'account.html';
        return;
      }

      document.getElementById('dashboard').classList.add('visible');
      document.getElementById('topbar-user-email').textContent = user.email;
      document.getElementById('account-email-display').textContent = user.email;
      document.getElementById('account-avatar').textContent = (user.email || 'A')[0].toUpperCase();
      document.getElementById('topbar-user-email').title = user.email || '';

      // Load data in parallel
      await loadProducts(); // must complete before menu editor renders (populates allProducts for dropdowns)
      await Promise.all([loadMenuFromSupabase(), loadMenuSchedule(), loadSavedMenus(), loadLandingContent()]);

      // Lazy-load locations tab on first click
      let locationsTabLoaded = false;
      document.querySelector('[data-tab="locations"]')?.addEventListener('click', async () => {
        if (!locationsTabLoaded) { locationsTabLoaded = true; await loadLocations(); }
      }, { once: true });

      // Lazy-load club tab on first click
      let clubTabLoaded = false;
      document.querySelector('[data-tab="club"]')?.addEventListener('click', async () => {
        if (!clubTabLoaded) { clubTabLoaded = true; await loadClubTab(); }
      }, { once: true });

      // Lazy-load customers tab on first click
      let customersTabLoaded = false;
      document.querySelector('[data-tab="customers"]')?.addEventListener('click', async () => {
        if (!customersTabLoaded) { customersTabLoaded = true; await loadCustomersTab(); }
      }, { once: true });
    }

    // ── Logout ────────────────────────────────────────────────────────────────
    async function signOutToAccount() {
      await sb?.auth.signOut();
      window.location.href = 'account.html';
    }
    document.getElementById('logout-btn').addEventListener('click', signOutToAccount);
    document.getElementById('band-signout-btn')?.addEventListener('click', signOutToAccount);

    // Admin API calls carry the session token; the server checks the admins table.
    async function adminFetch(path, options = {}) {
      const { data: { session } } = await sb.auth.getSession();
      const r = await fetch(path, {
        ...options,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}`, ...(options.headers || {}) },
      }).catch(() => null);
      if (!r) throw new Error('Network error — please try again.');
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
      return body;
    }

    // Wire sidebar sign-out
    const sidebarSignout = document.getElementById('sidebar-signout-btn');
    if (sidebarSignout) {
      sidebarSignout.classList.remove('hidden');
      sidebarSignout.addEventListener('click', async () => {
        await sb.auth.signOut();
        window.location.href = 'account.html';
      });
    }

    // ── Tabs ──────────────────────────────────────────────────────────────────
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => {
          b.classList.remove('active'); b.setAttribute('aria-selected','false');
        });
        document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        btn.classList.add('active'); btn.setAttribute('aria-selected','true');
        document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
      });
    });

    // ── Stripe Catalogue ──────────────────────────────────────────────────────
    async function loadProducts() {
      const grid = document.getElementById('product-grid');
      const r = await fetch('/api/stripe/products').catch(() => null);
      if (!r || !r.ok) {
        grid.innerHTML = '<p class="grid-message">Could not load Stripe products. Check STRIPE_SECRET_KEY in .env.</p>';
        return;
      }
      const data = await r.json();
      if (data.error) {
        grid.innerHTML = `<p class="grid-message grid-error">${escHtml(data.error)}</p>`;
        return;
      }
      allProducts = data.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      renderProductGrid(allProducts);
    }

    function renderProductGrid(products) {
      const grid = document.getElementById('product-grid');
      if (!products.length) {
        grid.innerHTML = '<p class="grid-message">No active products found in your Stripe account.</p>';
        return;
      }
      // Card face: photo, label, price — nothing else (site change #3).
      // The price is the live Stripe default price from /api/stripe/products.
      grid.innerHTML = products.map(p => `
        <a class="product-card" href="product.html?id=${encodeURIComponent(p.id)}" aria-label="Edit ${escHtml(p.name)}">
          ${p.images && p.images[0]
            ? `<img class="product-card-img" src="${escHtml(p.images[0])}" alt="" loading="lazy" />`
            : `<div class="product-card-img product-card-img-empty" aria-hidden="true"></div>`}
          <div class="product-card-body">
            <div class="product-name">${escHtml(p.name)}</div>
            <div class="product-price">${escHtml(p.price_formatted || '—')}</div>
          </div>
        </a>
      `).join('');
    }

    document.getElementById('product-search').addEventListener('input', e => {
      const q = e.target.value.toLowerCase();
      renderProductGrid(allProducts.filter(p =>
        p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q)
      ));
    });

    // ── Menu Editor ───────────────────────────────────────────────────────────
    async function loadMenuFromSupabase() {
      const { data: dbSections } = await sb
        .from('menu_sections').select('id, title, sort_order').order('sort_order');
      const { data: dbItems } = await sb
        .from('menu_items').select('id, section_id, stripe_product_id, sort_order').order('sort_order');

      const itemsMap = {};
      (dbItems || []).forEach(i => {
        if (!itemsMap[i.section_id]) itemsMap[i.section_id] = [];
        itemsMap[i.section_id].push({ id: i.id, stripe_product_id: i.stripe_product_id });
      });

      sections = (dbSections || []).map(s => ({
        id: s.id,
        title: s.title,
        items: (itemsMap[s.id] || []).map(i => ({ id: i.id, stripe_product_id: i.stripe_product_id })),
      }));

      renderMenuEditor();
    }

    function renderMenuEditor() {
      const container = document.getElementById('sections-container');
      container.innerHTML = '';
      sections.forEach((sec, si) => renderSection(container, sec, si));
    }

    const DRAG_HANDLE_SVG = `<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.2"/><circle cx="7" cy="3" r="1.2"/><circle cx="3" cy="7" r="1.2"/><circle cx="7" cy="7" r="1.2"/><circle cx="3" cy="11" r="1.2"/><circle cx="7" cy="11" r="1.2"/></svg>`;

    function renderSection(container, sec, si) {
      const block = document.createElement('div');
      block.className = 'section-block';
      block.dataset.si = si;
      block.draggable = true;

      block.addEventListener('dragstart', e => {
        dragState = { type: 'section', si };
        e.dataTransfer.effectAllowed = 'move';
        block.classList.add('dragging');
      });
      block.addEventListener('dragend', () => {
        dragState = null;
        block.classList.remove('dragging');
        document.querySelectorAll('.section-block.drag-over').forEach(el => el.classList.remove('drag-over'));
      });
      block.addEventListener('dragover', e => {
        if (!dragState || dragState.type !== 'section') return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        document.querySelectorAll('.section-block.drag-over').forEach(el => el.classList.remove('drag-over'));
        block.classList.add('drag-over');
      });
      block.addEventListener('drop', e => {
        e.preventDefault();
        if (!dragState || dragState.type !== 'section') return;
        const fromSi = dragState.si;
        const toSi = parseInt(block.dataset.si, 10);
        if (fromSi === toSi) return;
        const moved = sections.splice(fromSi, 1)[0];
        sections.splice(toSi, 0, moved);
        dragState = null;
        renderMenuEditor();
      });

      // Title row
      const titleRow = document.createElement('div');
      titleRow.className = 'section-title-row';

      const sectionHandle = document.createElement('div');
      sectionHandle.className = 'drag-handle';
      sectionHandle.setAttribute('aria-label', 'Drag to reorder section');
      sectionHandle.innerHTML = DRAG_HANDLE_SVG;

      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.className = 'section-title-input';
      titleInput.value = sec.title;
      titleInput.placeholder = 'Section title…';
      titleInput.setAttribute('aria-label', 'Section title');
      titleInput.addEventListener('input', e => { sections[si].title = e.target.value; });

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'icon-btn';
      deleteBtn.type = 'button';
      deleteBtn.title = 'Delete section';
      deleteBtn.setAttribute('aria-label', 'Delete section');
      deleteBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true"><path d="M2 2l9 9M11 2l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
      deleteBtn.addEventListener('click', () => {
        sections.splice(si, 1);
        renderMenuEditor();
      });

      titleRow.appendChild(sectionHandle);
      titleRow.appendChild(titleInput);
      titleRow.appendChild(deleteBtn);
      block.appendChild(titleRow);

      // Items
      const itemsList = document.createElement('div');
      itemsList.className = 'items-list';
      sec.items.forEach((item, ii) => renderItem(itemsList, item, si, ii));
      block.appendChild(itemsList);

      // Add item button
      const addItemBtn = document.createElement('button');
      addItemBtn.className = 'add-item-link';
      addItemBtn.type = 'button';
      addItemBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true"><line x1="5.5" y1="1" x2="5.5" y2="10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><line x1="1" y1="5.5" x2="10" y2="5.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg> Add Item`;
      addItemBtn.addEventListener('click', () => {
        sections[si].items.push({ stripe_product_id: '' });
        renderMenuEditor();
        // Focus the new select
        setTimeout(() => {
          const selects = container.querySelectorAll(`.section-block[data-si="${si}"] .item-select`);
          if (selects.length) selects[selects.length - 1].focus();
        }, 50);
      });
      block.appendChild(addItemBtn);

      container.appendChild(block);
    }

    function renderItem(list, item, si, ii) {
      const row = document.createElement('div');
      row.className = 'item-row';
      row.draggable = true;

      row.addEventListener('dragstart', e => {
        e.stopPropagation();
        dragState = { type: 'item', si, ii };
        e.dataTransfer.effectAllowed = 'move';
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => {
        dragState = null;
        row.classList.remove('dragging');
        document.querySelectorAll('.item-row.drag-over').forEach(el => el.classList.remove('drag-over'));
      });
      row.addEventListener('dragover', e => {
        if (!dragState || dragState.type !== 'item' || dragState.si !== si) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        document.querySelectorAll('.item-row.drag-over').forEach(el => el.classList.remove('drag-over'));
        row.classList.add('drag-over');
      });
      row.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!dragState || dragState.type !== 'item' || dragState.si !== si) return;
        const fromIi = dragState.ii;
        const toIi = ii;
        if (fromIi === toIi) return;
        const items = sections[si].items;
        const moved = items.splice(fromIi, 1)[0];
        items.splice(toIi, 0, moved);
        dragState = null;
        renderMenuEditor();
      });

      const itemHandle = document.createElement('div');
      itemHandle.className = 'drag-handle';
      itemHandle.setAttribute('aria-label', 'Drag to reorder item');
      itemHandle.innerHTML = DRAG_HANDLE_SVG;

      // Product select
      const select = document.createElement('select');
      select.className = 'item-select';
      select.setAttribute('aria-label', 'Choose product');

      const blank = document.createElement('option');
      blank.value = ''; blank.textContent = '— choose product —';
      select.appendChild(blank);

      allProducts.forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name + (p.price_formatted ? ` — ${p.price_formatted}` : '');
        if (p.id === item.stripe_product_id) opt.selected = true;
        select.appendChild(opt);
      });
      select.addEventListener('change', e => { sections[si].items[ii].stripe_product_id = e.target.value; });

      // Dots visual
      const dots = document.createElement('span');
      dots.className = 'item-dots-visual';
      dots.setAttribute('aria-hidden', 'true');

      // Remove button
      const removeBtn = document.createElement('button');
      removeBtn.className = 'icon-btn'; removeBtn.type = 'button';
      removeBtn.title = 'Remove item'; removeBtn.setAttribute('aria-label', 'Remove item');
      removeBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 11 11" fill="none"><path d="M1.5 1.5l8 8M9.5 1.5l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
      removeBtn.addEventListener('click', () => {
        sections[si].items.splice(ii, 1);
        renderMenuEditor();
      });

      row.append(itemHandle, select, dots, removeBtn);
      list.appendChild(row);
    }

    document.getElementById('add-section-btn').addEventListener('click', () => {
      sections.push({ title: '', items: [] });
      renderMenuEditor();
      setTimeout(() => {
        const inputs = document.querySelectorAll('.section-title-input');
        if (inputs.length) inputs[inputs.length - 1].focus();
      }, 50);
    });

    // ── Preview Draft ────────────────────────────────────────────────────────
    document.getElementById('preview-draft-btn').addEventListener('click', () => {
      const draft = sections.map(sec => ({
        title: sec.title,
        items: sec.items.filter(i => i.stripe_product_id).map(i => ({ stripe_product_id: i.stripe_product_id })),
      }));
      sessionStorage.setItem('menu_draft', JSON.stringify(draft));
      window.open('menu.html?preview=draft', '_blank');
    });

    // ── Publish ───────────────────────────────────────────────────────────────
    document.getElementById('publish-btn').addEventListener('click', async () => {
      const btn = document.getElementById('publish-btn');
      btn.disabled = true;
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.6" stroke-dasharray="8 8"><animateTransform attributeName="transform" type="rotate" from="0 7 7" to="360 7 7" dur=".8s" repeatCount="indefinite"/></circle></svg> Publishing…`;

      try {
        // 1. Delete all existing sections (cascade deletes items)
        const { error: delErr } = await sb
          .from('menu_sections')
          .delete()
          .neq('id', '00000000-0000-0000-0000-000000000000'); // delete all
        if (delErr) throw delErr;

        // 2. Insert sections
        for (let si = 0; si < sections.length; si++) {
          const sec = sections[si];
          if (!sec.title.trim()) continue;

          const { data: newSec, error: secErr } = await sb
            .from('menu_sections')
            .insert({ title: sec.title.trim(), sort_order: si })
            .select('id')
            .single();
          if (secErr) throw secErr;

          // 3. Insert items for this section
          const validItems = sec.items.filter(i => i.stripe_product_id);
          if (validItems.length) {
            const { error: itemErr } = await sb
              .from('menu_items')
              .insert(validItems.map((item, ii) => ({
                section_id: newSec.id,
                stripe_product_id: item.stripe_product_id,
                sort_order: ii,
              })));
            if (itemErr) throw itemErr;
          }
        }

        showToast('Menu published successfully!');
        await loadMenuFromSupabase(); // refresh IDs
      } catch (err) {
        showToast('Publish failed: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 10l4-7 4 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><line x1="4.5" y1="7.5" x2="9.5" y2="7.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg> Publish Menu`;
      }
    });

    // ── Menu Schedule ─────────────────────────────────────────────────────────
    async function loadMenuSchedule() {
      const { data } = await sb.from('menu_schedule').select('*').eq('id', 1).maybeSingle();
      if (data) {
        document.getElementById('schedule-start').value = data.start_date || '';
        document.getElementById('schedule-end').value = data.end_date || '';
        document.getElementById('schedule-message').value = data.message || '';
      }
      // Sync calendar UI with loaded data
      if (typeof initScheduleCalendar === 'function') initScheduleCalendar();
    }

    document.getElementById('btn-save-schedule').addEventListener('click', async () => {
      const btn = document.getElementById('btn-save-schedule');
      btn.disabled = true;
      const start   = document.getElementById('schedule-start').value || null;
      const end     = document.getElementById('schedule-end').value || null;
      const message = document.getElementById('schedule-message').value.trim() || null;
      const { error } = await sb.from('menu_schedule').upsert(
        { id: 1, start_date: start, end_date: end, message, updated_at: new Date().toISOString() },
        { onConflict: 'id' }
      );
      if (error) showToast('Failed: ' + error.message, true);
      else showToast('Schedule saved');
      btn.disabled = false;
    });

    // ── Saved Menus ───────────────────────────────────────────────────────────
    async function loadSavedMenus() {
      const { data } = await sb.from('saved_menus').select('*').order('created_at', { ascending: false });
      savedMenus = data || [];
      renderSavedMenusTab();
    }

    function renderSavedMenusTab() {
      const list = document.getElementById('saved-menus-list');
      if (!list) return;
      if (!savedMenus.length) {
        list.innerHTML = '<div class="empty-state">No saved menus yet.<br>Build a menu and click "Save Snapshot" to store it here.</div>';
        return;
      }
      list.innerHTML = savedMenus.map(m => {
        const date = new Date(m.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        const sectionCount = (m.sections || []).length;
        return `
        <div class="saved-menu-card">
          <div class="saved-menu-card-info">
            <div class="saved-menu-title">${escHtml(m.title)}</div>
            <div class="saved-menu-meta">Saved ${escHtml(date)} &middot; ${sectionCount} section${sectionCount !== 1 ? 's' : ''}</div>
          </div>
          <button class="btn-load" data-id="${escHtml(m.id)}" type="button">Load into Editor</button>
          <button class="btn-del-saved" data-id="${escHtml(m.id)}" type="button">Delete</button>
        </div>`;
      }).join('');

      list.querySelectorAll('.btn-load').forEach(btn =>
        btn.addEventListener('click', () => loadSavedMenu(btn.dataset.id))
      );
      list.querySelectorAll('.btn-del-saved').forEach(btn =>
        btn.addEventListener('click', () => deleteSavedMenu(btn.dataset.id))
      );
    }

    function loadSavedMenu(id) {
      const menu = savedMenus.find(m => m.id === id);
      if (!menu) return;
      if (!confirm(`Load "${menu.title}" into the editor?\nThis replaces your current unsaved changes.`)) return;
      sections = (menu.sections || []).map(sec => ({
        title: sec.title,
        items: (sec.items || []).map(i => ({ stripe_product_id: i.stripe_product_id }))
      }));
      loadedMenuId = id;
      renderMenuEditor();
      // Pre-fill the snapshot title and show update button
      document.getElementById('save-menu-title').value = menu.title;
      updateSaveMenuUI();
      // Switch to Menu Editor tab
      document.querySelectorAll('.tab-btn').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-selected','false'); });
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      const menuBtn = document.querySelector('[data-tab="menu"]');
      menuBtn.classList.add('active'); menuBtn.setAttribute('aria-selected','true');
      document.getElementById('tab-menu').classList.add('active');
      showToast(`"${menu.title}" loaded — publish when ready`);
    }

    async function deleteSavedMenu(id) {
      const menu = savedMenus.find(m => m.id === id);
      if (!menu || !confirm(`Delete "${menu.title}"?`)) return;
      const { error } = await sb.from('saved_menus').delete().eq('id', id);
      if (error) showToast('Delete failed', true);
      else { showToast('Deleted'); await loadSavedMenus(); }
    }

    function updateSaveMenuUI() {
      const updateBtn = document.getElementById('btn-update-menu');
      if (loadedMenuId) {
        updateBtn.classList.remove('hidden');
      } else {
        updateBtn.classList.add('hidden');
      }
    }

    document.getElementById('btn-save-menu').addEventListener('click', async () => {
      const btn = document.getElementById('btn-save-menu');
      const title = document.getElementById('save-menu-title').value.trim();
      if (!title) { showToast('Enter a snapshot title first', true); return; }
      btn.disabled = true;
      const snapshot = sections.map(sec => ({
        title: sec.title,
        items: sec.items.map(i => ({ stripe_product_id: i.stripe_product_id }))
      }));
      const { error } = await sb.from('saved_menus').insert({ title, sections: snapshot });
      if (error) showToast('Save failed: ' + error.message, true);
      else {
        showToast(`"${title}" saved`);
        document.getElementById('save-menu-title').value = '';
        loadedMenuId = null;
        updateSaveMenuUI();
        await loadSavedMenus();
      }
      btn.disabled = false;
    });

    document.getElementById('btn-update-menu').addEventListener('click', async () => {
      if (!loadedMenuId) return;
      const btn = document.getElementById('btn-update-menu');
      const title = document.getElementById('save-menu-title').value.trim();
      if (!title) { showToast('Enter a snapshot title first', true); return; }
      btn.disabled = true;
      const snapshot = sections.map(sec => ({
        title: sec.title,
        items: sec.items.map(i => ({ stripe_product_id: i.stripe_product_id }))
      }));
      const { error } = await sb.from('saved_menus').update({ title, sections: snapshot }).eq('id', loadedMenuId);
      if (error) showToast('Update failed: ' + error.message, true);
      else {
        showToast(`"${title}" updated`);
        await loadSavedMenus();
      }
      btn.disabled = false;
    });

    // ── Landing Page Content ──────────────────────────────────────────────────
    async function loadLandingContent() {
      const { data } = await sb.from('site_content').select('key, value');
      const imgPreviewMap = {
        'landing-hero':   'lc-preview-hero',
        'landing-card-1': 'lc-preview-1',
        'landing-card-2': 'lc-preview-2',
        'landing-card-3': 'lc-preview-3',
      };
      (data || []).forEach(({ key, value }) => {
        if (!value) return;
        if (imgPreviewMap[key]) {
          const el = document.getElementById(imgPreviewMap[key]);
          if (el) el.src = value;
        }
        // Text inputs: key like "lp-welcome-heading" → input id "inp-welcome-heading"
        if (key.startsWith('lp-')) {
          const el = document.getElementById('inp-' + key.slice(3));
          if (el) el.value = value;
        }
      });
    }

    // Phone photos are often 3–10 MB and 4000px+. Shrink to web size and save as
    // JPEG so uploads are fast, stay under bucket limits, and the homepage loads
    // quickly. Falls back to the original file if the browser can't decode it.
    async function prepareSitePhoto(file, maxSide = 1800) {
      try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
        const w = Math.round(bitmap.width * scale);
        const h = Math.round(bitmap.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF'; // transparent PNGs get a white background, not black
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(bitmap, 0, 0, w, h);
        bitmap.close?.();
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
        if (blob) return { blob, ext: 'jpg', type: 'image/jpeg' };
      } catch (err) {
        console.warn('[landing] could not resize photo, uploading original:', err);
      }
      const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
      return { blob: file, ext, type: file.type || 'image/jpeg' };
    }

    // Image file inputs
    document.querySelectorAll('.lc-file-input').forEach(input => {
      input.addEventListener('change', () => {
        const file = input.files[0];
        if (!file) return;
        const previewEl = document.getElementById(input.dataset.preview);
        const nameEl   = document.getElementById(input.dataset.name);
        const saveBtn  = input.closest('.lc-row').querySelector('.lc-upload-btn');
        previewEl.src = URL.createObjectURL(file);
        nameEl.textContent = file.name;
        saveBtn.disabled = false;
      });
    });

    document.querySelectorAll('.lc-upload-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key     = btn.dataset.key;
        const inputEl = document.getElementById(btn.dataset.input);
        const file    = inputEl.files[0];
        if (!file) return;

        btn.disabled = true;
        btn.textContent = 'Saving…';

        const img  = await prepareSitePhoto(file);
        const path = `${key}.${img.ext}`;
        const { error: upErr } = await sb.storage
          .from('site-images')
          .upload(path, img.blob, { upsert: true, contentType: img.type, cacheControl: '3600' });

        if (upErr) {
          const blocked = /row-level security|unauthorized|403/i.test(upErr.message || '');
          showToast(blocked
            ? 'Upload blocked — photo uploads need to be switched on in the database (ask Eric).'
            : 'Upload failed: ' + upErr.message, true);
          btn.disabled = false;
          btn.innerHTML = '<svg width="11" height="11" viewBox="0 0 14 14" fill="none"><path d="M2 7l3.5 3.5L12 3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg> Save';
          return;
        }

        const { data: { publicUrl } } = sb.storage.from('site-images').getPublicUrl(path);
        const bustUrl = publicUrl + '?t=' + Date.now();
        const { error: dbErr } = await sb.from('site_content')
          .upsert({ key, value: bustUrl }, { onConflict: 'key' });

        if (dbErr) showToast('Save failed: ' + dbErr.message, true);
        else showToast('Image saved');

        btn.disabled = false;
        btn.innerHTML = '<svg width="11" height="11" viewBox="0 0 14 14" fill="none"><path d="M2 7l3.5 3.5L12 3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg> Save';
      });
    });

    // Cache original labels before any interaction
    document.querySelectorAll('.lp-text-save-btn').forEach(btn => {
      btn.setAttribute('data-label', btn.textContent.trim());
    });

    // Text / textarea save buttons
    document.querySelectorAll('.lp-text-save-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const originalLabel = btn.getAttribute('data-label') || 'Save';
        const isMulti = btn.dataset.multi === 'true';
        btn.disabled = true;
        btn.textContent = 'Saving…';

        let rows;
        if (isMulti) {
          const keys   = btn.dataset.key.split(',');
          const inputs = btn.dataset.inputs.split(',');
          rows = keys.map((k, i) => ({ key: k.trim(), value: document.getElementById(inputs[i].trim())?.value.trim() || '' }));
        } else {
          const inputEl = document.getElementById(btn.dataset.input);
          rows = [{ key: btn.dataset.key, value: inputEl?.value.trim() || '' }];
        }

        const { error } = await sb.from('site_content').upsert(rows, { onConflict: 'key' });
        if (error) {
          showToast('Save failed: ' + error.message, true);
        } else {
          showToast('Saved');
          // Update map preview when address is saved
          if (btn.dataset.key === 'lp-address') {
            const addr = rows[0].value;
            const mapFrame = document.getElementById('admin-map-preview');
            if (mapFrame && addr) mapFrame.src = `https://maps.google.com/maps?q=${encodeURIComponent(addr)}&output=embed`;
          }
        }

        btn.disabled = false;
        btn.textContent = originalLabel;
      });
    });

    // ── Pickup Locations ──────────────────────────────────────────────────────
    async function loadLocations() {
      const list = document.getElementById('locations-list');
      const { data, error } = await sb
        .from('pickup_locations')
        .select('*')
        .order('sort_order');

      if (error) {
        list.innerHTML = '<p class="grid-message grid-error">Failed to load locations.</p>';
        return;
      }

      renderLocations(data || []);

      document.getElementById('btn-add-location').addEventListener('click', () => {
        openLocationModal(null);
      });
    }

    function renderLocations(locations) {
      const list = document.getElementById('locations-list');
      if (!locations.length) {
        list.innerHTML = '<p class="empty-state">No pickup locations yet. Click "Add Location" to create one.</p>';
        return;
      }

      list.innerHTML = locations.map(loc => `
        <div class="location-card" data-id="${escHtml(loc.id)}">
          <div class="location-card-header">
            <div class="location-card-title">
              <strong>${escHtml(loc.name)}</strong>
              <span class="location-status-pill ${loc.active ? 'pill-active' : 'pill-inactive'}">${loc.active ? 'Active' : 'Inactive'}</span>
              ${loc.club_only ? '<span class="location-status-pill pill-club">Club members only</span>' : ''}
            </div>
            <div class="location-card-actions">
              <button type="button" class="btn-ghost-sm btn-edit-location" data-id="${escHtml(loc.id)}">Edit</button>
              <button type="button" class="btn-ghost-sm btn-delete-location" data-id="${escHtml(loc.id)}">Delete</button>
            </div>
          </div>
          <div class="location-card-body">
            <div class="location-detail">${escHtml(loc.address)}</div>
            ${loc.hours ? `<div class="location-detail location-hours">${escHtml(loc.hours)}</div>` : ''}
            ${loc.notes ? `<div class="location-detail location-notes">${escHtml(loc.notes)}</div>` : ''}
          </div>
        </div>
      `).join('');

      list.querySelectorAll('.btn-edit-location').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          const { data } = await sb.from('pickup_locations').select('*').eq('id', id).maybeSingle();
          if (data) openLocationModal(data);
        });
      });

      list.querySelectorAll('.btn-delete-location').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          if (!confirm('Delete this pickup location? This will clear it from any customer profiles that selected it.')) return;
          const { error } = await sb.from('pickup_locations').delete().eq('id', id);
          if (error) { showToast('Delete failed: ' + error.message, true); return; }
          showToast('Location deleted');
          await reloadLocations();
        });
      });
    }

    async function reloadLocations() {
      const { data } = await sb.from('pickup_locations').select('*').order('sort_order');
      renderLocations(data || []);
    }

    function openLocationModal(existing) {
      // Remove any existing modal
      document.getElementById('location-modal')?.remove();

      const modal = document.createElement('div');
      modal.id = 'location-modal';
      modal.className = 'modal-overlay';
      modal.innerHTML = `
        <div class="modal-panel">
          <div class="modal-header">
            <h3 class="modal-title">${existing ? 'Edit Location' : 'Add Pickup Location'}</h3>
            <button type="button" class="modal-close" id="location-modal-close" aria-label="Close">&times;</button>
          </div>
          <div class="modal-body">
            <div class="admin-field">
              <label class="admin-label" for="loc-name">Name <span class="required-star">*</span></label>
              <input type="text" class="admin-input" id="loc-name" placeholder="e.g. Hope Farmers Market" value="${escHtml(existing?.name || '')}" />
            </div>
            <div class="admin-field">
              <label class="admin-label" for="loc-address">Address <span class="required-star">*</span></label>
              <input type="text" class="admin-input" id="loc-address" placeholder="e.g. 123 Main St, Hope, IN 47246" value="${escHtml(existing?.address || '')}" />
            </div>
            <div class="admin-field">
              <label class="admin-label" for="loc-hours">Hours / Pickup Window</label>
              <input type="text" class="admin-input" id="loc-hours" placeholder="e.g. Saturdays 8am–12pm" value="${escHtml(existing?.hours || '')}" />
            </div>
            <div class="admin-field">
              <label class="admin-label" for="loc-notes">Notes / Instructions</label>
              <input type="text" class="admin-input" id="loc-notes" placeholder="e.g. Look for the blue tent" value="${escHtml(existing?.notes || '')}" />
            </div>
            <div class="admin-field">
              <label class="admin-label" for="loc-calendar">Calendar Event ID <span class="admin-label-note">(optional)</span></label>
              <input type="text" class="admin-input" id="loc-calendar" placeholder="Google Calendar event ID" value="${escHtml(existing?.calendar_event_id || '')}" />
            </div>
            <div class="admin-field admin-field-inline">
              <label class="admin-label" for="loc-active">Active (visible to customers)</label>
              <input type="checkbox" id="loc-active" ${existing?.active !== false ? 'checked' : ''} />
            </div>
            <div class="admin-field admin-field-inline">
              <label class="admin-label" for="loc-club-only">Club members only <span class="admin-label-note">(Bread Box Club delivery stop — non-members see it greyed out)</span></label>
              <input type="checkbox" id="loc-club-only" ${existing?.club_only ? 'checked' : ''} />
            </div>
            <div class="admin-field">
              <label class="admin-label" for="loc-sort">Sort Order</label>
              <input type="number" class="admin-input admin-input-sm" id="loc-sort" min="0" max="999" value="${existing?.sort_order ?? 0}" />
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn-ghost-sm" id="location-modal-cancel">Cancel</button>
            <button type="button" class="btn-secondary" id="location-modal-save">
              ${existing ? 'Save Changes' : 'Add Location'}
            </button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);

      modal.querySelector('#location-modal-close').addEventListener('click', () => modal.remove());
      modal.querySelector('#location-modal-cancel').addEventListener('click', () => modal.remove());
      modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

      modal.querySelector('#location-modal-save').addEventListener('click', async () => {
        const saveBtn = modal.querySelector('#location-modal-save');
        const name = modal.querySelector('#loc-name').value.trim();
        const address = modal.querySelector('#loc-address').value.trim();
        if (!name || !address) { showToast('Name and address are required', true); return; }

        const payload = {
          name,
          address,
          hours: modal.querySelector('#loc-hours').value.trim() || null,
          notes: modal.querySelector('#loc-notes').value.trim() || null,
          calendar_event_id: modal.querySelector('#loc-calendar').value.trim() || null,
          active: modal.querySelector('#loc-active').checked,
          club_only: modal.querySelector('#loc-club-only').checked,
          sort_order: parseInt(modal.querySelector('#loc-sort').value, 10) || 0,
        };

        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';

        let error;
        if (existing) {
          ({ error } = await sb.from('pickup_locations').update(payload).eq('id', existing.id));
        } else {
          ({ error } = await sb.from('pickup_locations').insert(payload));
        }

        if (error) {
          showToast('Save failed: ' + error.message, true);
          saveBtn.disabled = false;
          saveBtn.textContent = existing ? 'Save Changes' : 'Add Location';
          return;
        }

        showToast(existing ? 'Location updated' : 'Location added');
        modal.remove();
        await reloadLocations();
      });
    }

    // ── Club Admin ────────────────────────────────────────────────────────────
    // Members come from /api/admin/customers?view=club (service role + live
    // Stripe status). Reading club_members from the browser only returned the
    // admin's own row, which is why this tab used to show 0 members.
    const REFERRAL_MILESTONES = [1, 3, 5];
    let clubMembers = [];
    const fmtShortDate = iso => iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

    async function loadClubTab() {
      document.getElementById('club-member-search').addEventListener('input', renderClubMembers);
      document.getElementById('club-sync-btn').addEventListener('click', syncClubFromStripe);
      setupRewardSaveButtons();
      await Promise.all([loadClubMembers(), loadClubReferrals(), loadRewardTexts()]);
    }

    async function loadClubMembers() {
      const tbody = document.getElementById('club-members-tbody');
      try {
        const data = await adminFetch('/api/admin/customers?view=club');
        clubMembers = data.members || [];

        const plan = data.plan || {};
        const amount = plan.amount != null ? fmtUSD.format(plan.amount / 100) : '$4.99';
        const active = clubMembers.filter(m => m.status === 'active' || m.status === 'past_due').length;
        document.getElementById('club-plan-line').textContent =
          `${amount} / ${plan.interval || 'month'} · ${active} active member${active === 1 ? '' : 's'} · billed through Stripe`;
        if (plan.payment_link) document.getElementById('club-payment-link').href = plan.payment_link;

        const unlinked = data.unlinked || [];
        const box = document.getElementById('club-unlinked');
        box.classList.toggle('hidden', !unlinked.length);
        if (unlinked.length) {
          const who = unlinked.map(u => u.name || u.email).filter(Boolean).join(', ');
          document.getElementById('club-unlinked-text').textContent =
            `${unlinked.length} Stripe subscription${unlinked.length === 1 ? ' isn’t' : 's aren’t'} linked to a site account yet${who ? ` (${who})` : ''}. Linking matches them by email — an account is created if none exists.`;
        }
        renderClubMembers();
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="6" class="club-table-loading">Could not load members: ${escHtml(err.message)}</td></tr>`;
      }
    }

    function memberBillingText(m) {
      if (!m.stripe) return m.status === 'cancelled' ? 'Ended' : 'No Stripe subscription';
      if (m.stripe.status === 'canceled') return `Ended ${fmtShortDate(m.stripe.current_period_end)}`;
      if (m.stripe.cancel_at_period_end) return `Cancels ${fmtShortDate(m.stripe.current_period_end)}`;
      if (m.status === 'past_due') return 'Payment failed';
      return `Renews ${fmtShortDate(m.stripe.current_period_end)}`;
    }

    function renderClubMembers() {
      const tbody = document.getElementById('club-members-tbody');
      const q = document.getElementById('club-member-search').value.trim().toLowerCase();
      const rows = clubMembers.filter(m => !q || `${m.name} ${m.email}`.toLowerCase().includes(q));

      if (!clubMembers.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="club-table-empty">No members yet — they appear here as soon as someone subscribes.</td></tr>`;
        return;
      }
      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="club-table-empty">No members match “${escHtml(q)}”.</td></tr>`;
        return;
      }
      const pill = { active: ['status-active', 'Active'], past_due: ['status-pastdue', 'Past Due'], cancelled: ['status-cancelled', 'Cancelled'] };
      tbody.innerHTML = rows.map(m => {
        const [cls, label] = pill[m.status] || ['status-pastdue', m.status || '—'];
        const stripeUrl = m.stripe_customer_id ? `https://dashboard.stripe.com/customers/${encodeURIComponent(m.stripe_customer_id)}` : null;
        return `<tr>
          <td>${escHtml(m.name || '—')}</td>
          <td>${escHtml(m.email || '—')}</td>
          <td>${escHtml(fmtShortDate(m.started_at))}</td>
          <td><span class="club-status-pill ${cls}">${escHtml(label)}</span></td>
          <td>${escHtml(memberBillingText(m))}</td>
          <td class="club-row-actions">
            <button type="button" class="btn-ghost-sm" data-customer="${escHtml(m.user_id)}">Customer</button>
            ${stripeUrl ? `<a class="btn-ghost-sm" href="${stripeUrl}" target="_blank" rel="noopener">Stripe ↗</a>` : ''}
          </td>
        </tr>`;
      }).join('');
      tbody.querySelectorAll('[data-customer]').forEach(btn => {
        btn.addEventListener('click', () => openCustomerFromElsewhere(btn.dataset.customer));
      });
    }

    async function syncClubFromStripe() {
      const btn = document.getElementById('club-sync-btn');
      btn.disabled = true; btn.textContent = 'Linking…';
      try {
        const { linked = [], failed = [] } = await adminFetch('/api/admin/customers?action=sync-club', { method: 'POST' });
        if (linked.length) showToast(`Linked ${linked.length} membership${linked.length === 1 ? '' : 's'}`);
        if (failed.length) showToast(`${failed.length} could not be linked: ${failed[0].reason}`, true);
        customersCache = null; // membership changed
        await loadClubMembers();
      } catch (err) {
        showToast('Link failed: ' + err.message, true);
      }
      btn.disabled = false; btn.textContent = 'Link to accounts';
    }

    async function loadClubReferrals() {
      const tbody = document.getElementById('club-referral-tbody');

      const { data: codes, error } = await sb
        .from('referral_codes')
        .select('user_id, code, created_at');

      if (error || !codes || !codes.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="club-table-empty">No referral activity yet</td></tr>`;
        return;
      }

      const { data: uses } = await sb.from('referral_uses').select('code');
      const useCounts = {};
      (uses || []).forEach(u => { useCounts[u.code] = (useCounts[u.code] || 0) + 1; });

      const userIds = codes.map(c => c.user_id);
      const { data: profiles } = await sb
        .from('profiles')
        .select('user_id, first_name, last_name')
        .in('user_id', userIds);
      const profileMap = {};
      (profiles || []).forEach(p => { profileMap[p.user_id] = p; });

      const rows = codes
        .map(c => ({ ...c, count: useCounts[c.code] || 0 }))
        .sort((a, b) => b.count - a.count)
        .filter(c => c.count > 0 || codes.length < 20);

      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="club-table-empty">No referrals recorded yet</td></tr>`;
        return;
      }

      tbody.innerHTML = rows.map(c => {
        const p = profileMap[c.user_id];
        const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || '—' : '—';
        const reached = REFERRAL_MILESTONES.filter(m => c.count >= m).pop() || null;
        const milestoneDisplay = reached ? `<span class="milestone-pill">${reached} ✓</span>` : '—';
        return `<tr>
          <td>${escHtml(name)}</td>
          <td><code class="ref-code-pill">${escHtml(c.code)}</code></td>
          <td class="ref-count-cell">${c.count}</td>
          <td>${milestoneDisplay}</td>
        </tr>`;
      }).join('');
    }

    // Inputs stay disabled and blank until the saved text arrives, so they never
    // show wording that differs from what's actually saved.
    async function loadRewardTexts() {
      const { data } = await sb.from('site_content')
        .select('key, value')
        .in('key', ['referral-reward-1', 'referral-reward-3', 'referral-reward-5']);
      const saved = Object.fromEntries((data || []).map(r => [r.key, r.value]));
      REFERRAL_MILESTONES.forEach(m => {
        const input = document.getElementById(`reward-text-${m}`);
        const btn = document.getElementById(`save-reward-${m}`);
        if (!input) return;
        input.value = saved[`referral-reward-${m}`] || '';
        input.placeholder = 'Describe the reward…';
        input.disabled = false;
        if (btn) btn.disabled = false;
      });
    }

    function setupRewardSaveButtons() {
      REFERRAL_MILESTONES.forEach(m => {
        const btnId = `save-reward-${m}`;
        document.getElementById(btnId)?.addEventListener('click', async () => {
          const btn = document.getElementById(btnId);
          const val = document.getElementById(`reward-text-${m}`).value.trim();
          if (!val) { showToast('Reward text can’t be empty', true); return; }
          btn.disabled = true; btn.textContent = 'Saving…';
          const { error } = await sb.from('site_content')
            .upsert({ key: `referral-reward-${m}`, value: val }, { onConflict: 'key' });
          btn.disabled = false; btn.textContent = 'Save';
          if (error) showToast('Save failed: ' + error.message, true);
          else showToast('Reward text saved');
        });
      });
    }

    // ── Customers (site change #4) ────────────────────────────────────────────
    // Read-only registry of every account (incl. guest-checkout accounts).
    // Passwords are never fetched — only that the account exists.
    let customersCache = null;
    let customersLoading = null;

    function getCustomers() {
      if (customersCache) return Promise.resolve(customersCache);
      if (!customersLoading) {
        customersLoading = adminFetch('/api/admin/customers')
          .then(d => { customersCache = d.customers || []; return customersCache; })
          .finally(() => { customersLoading = null; });
      }
      return customersLoading;
    }

    async function loadCustomersTab() {
      document.getElementById('customer-search').addEventListener('input', renderCustomerList);
      document.getElementById('customer-back-btn').addEventListener('click', showCustomerList);
      try {
        await getCustomers();
        renderCustomerList();
      } catch (err) {
        document.getElementById('customers-tbody').innerHTML =
          `<tr><td colspan="6" class="club-table-loading">Could not load customers: ${escHtml(err.message)}</td></tr>`;
      }
    }

    function customerBadges(c) {
      const badges = [];
      if (c.club_status === 'active' || c.club_status === 'past_due') badges.push('<span class="customer-badge badge-club">Club</span>');
      if (c.is_guest) badges.push(`<span class="customer-badge badge-guest" title="Created automatically at ${c.created_via === 'club_payment_link' ? 'Club signup' : 'guest checkout'} — no password set by the customer yet">Guest</span>`);
      return badges.join('');
    }

    // Customers CSV (Order Sheet export): every account, plus booth customers
    // who ordered in person without an account (deduped by email, then phone)
    async function exportCustomersCsv() {
      const btn = document.getElementById('customers-csv-btn');
      btn.disabled = true;
      try {
        const accounts = await getCustomers();
        if (!ordersLoaded) { ordersLoaded = true; await loadAllOrders(); }
        const seen = new Set();
        const rows = [['Name', 'Phone', 'Email', 'Type', 'Orders', 'Lifetime total']];
        const keyOf = (email, phone) => (email || '').trim().toLowerCase() || (phone || '').replace(/\D/g, '');
        accounts.forEach(c => {
          seen.add(keyOf(c.email, c.phone));
          rows.push([c.name, c.phone, c.email, c.is_guest ? 'Guest account' : 'Account', String(c.order_count), centsToDollars(c.lifetime_cents || 0)]);
        });
        const booth = new Map();
        allOrders.filter(o => o.source === 'booth').forEach(o => {
          const key = keyOf(o.customer_email, o.phone) || (o.customer_name || '').trim().toLowerCase();
          if (!key || seen.has(key)) return;
          const cur = booth.get(key) || { name: o.customer_name || '', phone: o.phone || '', email: o.customer_email || '', orders: 0, cents: 0 };
          cur.orders += 1;
          if (o.status !== 'cancelled') cur.cents += o.total_amount || 0;
          booth.set(key, cur);
        });
        booth.forEach(c => rows.push([c.name, c.phone, c.email, 'Booth (no account)', String(c.orders), centsToDollars(c.cents)]));
        const url = URL.createObjectURL(new Blob([rows.map(r => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `bloomin-acres-customers-${isoDate(new Date())}.csv`;
        a.click();
        URL.revokeObjectURL(url);
      } catch (err) {
        showToast(err.message || 'Export failed', true);
      } finally {
        btn.disabled = false;
      }
    }
    document.getElementById('customers-csv-btn')?.addEventListener('click', exportCustomersCsv);

    function renderCustomerList() {
      const tbody = document.getElementById('customers-tbody');
      const list = customersCache || [];
      const q = document.getElementById('customer-search').value.trim().toLowerCase();
      const rows = list.filter(c => !q || `${c.name} ${c.email} ${c.phone}`.toLowerCase().includes(q));
      const guests = list.filter(c => c.is_guest).length;
      document.getElementById('customer-summary').textContent =
        `${list.length} account${list.length === 1 ? '' : 's'} registered (${guests} created at guest checkout). Tap a customer to see their orders.`;

      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="club-table-empty">${q ? `No account matches “${escHtml(q)}”.` : 'No accounts yet.'}</td></tr>`;
        return;
      }
      tbody.innerHTML = rows.map(c => `
        <tr class="customer-row" tabindex="0" data-id="${escHtml(c.id)}">
          <td><span class="customer-name">${escHtml(c.name || '—')}</span>${customerBadges(c)}</td>
          <td>${escHtml(c.email)}</td>
          <td>${escHtml(c.phone || '—')}</td>
          <td>${escHtml(fmtShortDate(c.created_at))}</td>
          <td class="num">${c.order_count}</td>
          <td class="num">${fmtUSD.format((c.lifetime_cents || 0) / 100)}</td>
        </tr>`).join('');
      tbody.querySelectorAll('.customer-row').forEach(row => {
        const open = () => showCustomerDetail(row.dataset.id);
        row.addEventListener('click', open);
        row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
      });
    }

    function showCustomerList() {
      document.getElementById('customer-detail-view').classList.add('hidden');
      document.getElementById('customer-list-view').classList.remove('hidden');
    }

    let currentCustomerId = null;
    async function showCustomerDetail(id) {
      const c = (customersCache || []).find(x => x.id === id);
      if (!c) return;
      currentCustomerId = id;
      document.getElementById('customer-list-view').classList.add('hidden');
      document.getElementById('customer-detail-view').classList.remove('hidden');

      const clubLabel = { active: 'Active member', past_due: 'Member — payment due', cancelled: 'Former member' }[c.club_status] || 'Not a member';
      const createdVia = { guest_checkout: 'Guest checkout', club_payment_link: 'Club payment link', signup: 'Created their own account' }[c.created_via] || c.created_via;
      const fields = [
        ['Email', c.email],
        ['Phone', c.phone || '—'],
        ['Account created', `${fmtShortDate(c.created_at)} · ${createdVia}`],
        ['Last signed in', c.last_sign_in_at ? fmtShortDate(c.last_sign_in_at) : 'Never'],
        ['Birthday', c.birthday ? new Date(c.birthday + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : '—'],
        ['Bread Box Club', clubLabel],
        ['Orders', `${c.order_count} · ${fmtUSD.format((c.lifetime_cents || 0) / 100)} lifetime`],
      ];
      document.getElementById('customer-detail-card').innerHTML = `
        <div class="customer-detail-head">
          <div class="sidebar-avatar" aria-hidden="true">${escHtml((c.name || c.email || '?')[0].toUpperCase())}</div>
          <div><h3>${escHtml(c.name || c.email)}</h3>${customerBadges(c)}</div>
        </div>
        <dl class="customer-detail-grid">
          ${fields.map(([k, v]) => `<div><dt>${escHtml(k)}</dt><dd>${escHtml(v)}</dd></div>`).join('')}
        </dl>
        <div class="customer-birthday-edit">
          <label class="admin-label" for="cust-bday-input">Correct birthday <span class="admin-label-note">(customers can only set it once)</span></label>
          <div class="customer-birthday-row">
            <input type="date" class="admin-input" id="cust-bday-input" value="${escHtml(c.birthday || '')}" />
            <button type="button" class="btn-secondary" id="cust-bday-save">Save birthday</button>
          </div>
        </div>`;

      document.getElementById('cust-bday-save').addEventListener('click', async () => {
        const btn = document.getElementById('cust-bday-save');
        const birthday = document.getElementById('cust-bday-input').value || null;
        btn.disabled = true; btn.textContent = 'Saving…';
        try {
          await adminFetch('/api/admin/customers?action=set-birthday', {
            method: 'POST',
            body: JSON.stringify({ user_id: c.id, birthday }),
          });
          c.birthday = birthday;
          treatMemo.customers = null; // re-check birthday flags on orders
          showToast('Birthday saved');
          showCustomerDetail(c.id);
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false; btn.textContent = 'Save birthday';
        }
      });

      const listEl = document.getElementById('customer-orders-list');
      listEl.innerHTML = '<div class="skeleton-card"></div>';
      if (!ordersLoaded) { ordersLoaded = true; await loadAllOrders(); }
      const email = (c.email || '').toLowerCase();
      const orders = allOrders.filter(o => o.user_id === c.id || (!o.user_id && email && (o.customer_email || '').toLowerCase() === email));
      if (!orders.length) {
        listEl.innerHTML = '<div class="empty-state">No orders yet.</div>';
        return;
      }
      listEl.innerHTML = orders.map(orderCardHtml).join('');
      wireOrderCards(listEl);
    }

    async function openCustomerFromElsewhere(id) {
      document.querySelector('.tab-btn[data-tab="customers"]')?.click();
      try { await getCustomers(); } catch (err) { showToast(err.message, true); return; }
      renderCustomerList();
      showCustomerDetail(id);
    }

    // ── Orders ─────────────────────────────────────────────────────────────────
    let allOrders = [];
    let filteredOrders = [];
    let ordersLoaded = false;

    const fmtUSD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

    async function loadAllOrders() {
      const list = document.getElementById('admin-orders-list');
      const { data: orders, error } = await sb
        .from('orders')
        .select('*, order_items(*)')
        .order('created_at', { ascending: false });

      if (error) {
        list.innerHTML = `<p class="grid-message grid-error">Failed to load orders: ${escHtml(error.message)}</p>`;
        return;
      }

      // Fetch profiles for all unique user_ids
      const userIds = [...new Set((orders || []).map(o => o.user_id))];
      const profileMap = {};
      if (userIds.length) {
        const { data: profiles } = await sb
          .from('profiles')
          .select('user_id, first_name, last_name, phone')
          .in('user_id', userIds);
        (profiles || []).forEach(p => { profileMap[p.user_id] = p; });
      }

      allOrders = (orders || []).map(o => ({ ...o, profiles: profileMap[o.user_id] || null }));
      applyOrderFilters();

      // Club + birthday flags need the account registry (service role) — fill them in when it arrives
      getCustomers().then(() => { if (document.getElementById('tab-orders').classList.contains('active')) renderAdminOrders(); }).catch(() => {});
    }

    // The account behind an order: by user_id, else by email (admin-entered orders)
    function customerForOrder(order) {
      if (!customersCache) return null;
      const email = (order.customer_email || '').toLowerCase();
      return customersCache.find(c => c.id === order.user_id)
        || (email ? customersCache.find(c => (c.email || '').toLowerCase() === email) : null)
        || null;
    }

    // Birthday treat: one free item, good for 30 days starting on the birthday.
    // Returns that window's start date (YYYY-MM-DD) when the order falls in it.
    const BIRTHDAY_WINDOW_DAYS = 30;
    function birthdayWindowStart(birthday, orderIso) {
      if (!birthday) return null;
      const [, m, d] = birthday.split('-').map(Number);
      const od = new Date(orderIso); od.setHours(0, 0, 0, 0);
      for (const y of [od.getFullYear(), od.getFullYear() - 1]) { // late-Dec birthdays run into January
        const b = new Date(y, m - 1, d);
        const days = Math.round((od - b) / 86400000);
        if (days >= 0 && days < BIRTHDAY_WINDOW_DAYS) return `${y}-${m}-${d}`;
      }
      return null;
    }

    // Only a member's FIRST (non-cancelled) order in each birthday window gets
    // the treat. Recomputed whenever the order list or customer registry changes.
    let treatMemo = { orders: null, customers: null, ids: new Set() };
    function birthdayTreatOrderIds() {
      if (treatMemo.orders === allOrders && treatMemo.customers === customersCache) return treatMemo.ids;
      const ids = new Set();
      const claimed = new Set();
      [...allOrders]
        .filter(o => o.status !== 'cancelled' && !o.is_test)
        .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))
        .forEach(o => {
          const c = customerForOrder(o);
          const start = c && birthdayWindowStart(c.birthday, o.created_at);
          if (!start || claimed.has(c.id + '|' + start)) return;
          claimed.add(c.id + '|' + start);
          ids.add(o.id);
        });
      treatMemo = { orders: allOrders, customers: customersCache, ids };
      return ids;
    }

    function orderFlags(order) {
      const c = customerForOrder(order);
      const member = c && (c.club_status === 'active' || c.club_status === 'past_due');
      return { member: !!member, birthday: !!member && birthdayTreatOrderIds().has(order.id) };
    }

    function orderCardHtml(order) {
      const p = order.profiles;
      const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || order.customer_name || 'Unknown' : order.customer_name || 'Unknown';
      const phone = order.phone || p?.phone || '';
      const email = order.customer_email || '';
      const date = new Date(order.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
      const flags = orderFlags(order);
      const isBooth = order.source === 'booth';
      const unpaid = order.paid === false;
      const items = (order.order_items || []).map(i =>
        `<div class="admin-order-item"><span>${escHtml(i.product_name || i.stripe_product_id)} &times; ${i.quantity}</span><span>${fmtUSD.format((i.unit_amount * i.quantity) / 100)}</span></div>`
      ).join('');
      return `<div class="admin-order-card" data-order-id="${escHtml(order.id)}">
        <div class="admin-order-header">
          <div class="admin-order-customer">
            <strong>${escHtml(name)}</strong>
            <span class="customer-badge ${isBooth ? 'badge-booth' : 'badge-website'}">${isBooth ? 'Booth' : 'Website'}</span>
            ${unpaid ? '<span class="customer-badge badge-unpaid">Unpaid</span>' : ''}
            ${order.is_test ? '<span class="customer-badge badge-test" title="QuickBooks sandbox payment — no real money moved. Left out of totals, the Prep List and Analytics.">TEST</span>' : ''}
            ${order.qb_charge_id ? `<span class="customer-badge badge-qb" title="Paid by card through QuickBooks Payments">${order.refunded_at ? 'QuickBooks · Refunded' : 'QuickBooks'}</span>` : ''}
            ${flags.member ? '<span class="customer-badge badge-club">Club</span>' : ''}
            ${flags.birthday ? '<span class="customer-badge badge-birthday" title="First order in their 30-day birthday window — add their free treat">🎂 Birthday treat</span>' : ''}
            ${phone ? `<span class="admin-order-phone">${escHtml(phone)}</span>` : email ? `<span class="admin-order-phone">${escHtml(email)}</span>` : ''}
          </div>
          <div class="admin-order-meta">
            <span class="admin-order-date">${escHtml(date)}</span>
            <span class="admin-order-id">#${escHtml(order.id.slice(0,8))}</span>
          </div>
        </div>
        <div class="admin-order-body">
          <div class="admin-order-items">${items}</div>
          ${order.pickup_location_name || order.pickup_date ? `<div class="admin-order-pickup">Pickup: ${escHtml([fmtPickupDate(order.pickup_date), order.pickup_location_name].filter(Boolean).join(' · '))}</div>` : ''}
          ${order.notes ? `<div class="admin-order-notes">Note: ${escHtml(order.notes)}</div>` : ''}
          <div class="admin-order-footer">
            <div class="admin-order-total">${fmtUSD.format((order.total_amount || 0) / 100)}</div>
            <div class="admin-order-actions">
              ${order.qb_charge_id && !order.refunded_at ? `<button type="button" class="btn-ghost-sm btn-qb-refund" data-id="${escHtml(order.id)}" title="Give the full amount back to the card">Refund</button>` : ''}
              ${isBooth ? `<button type="button" class="btn-ghost-sm btn-toggle-paid" data-id="${escHtml(order.id)}" data-paid="${unpaid ? 'false' : 'true'}">${unpaid ? 'Mark paid' : 'Mark unpaid'}</button>` : ''}
              <select class="order-status-select status-${escHtml(order.status)}" data-id="${escHtml(order.id)}" aria-label="Order status">
                ${['paid','fulfilled','picked_up','cancelled'].map(s =>
                  `<option value="${s}" ${s === order.status ? 'selected' : ''}>${s === 'picked_up' ? 'Picked Up' : s.charAt(0).toUpperCase() + s.slice(1)}</option>`
                ).join('')}
              </select>
              <button type="button" class="btn-print-single icon-btn" data-id="${escHtml(order.id)}" title="Print ticket" aria-label="Print order ticket">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
              </button>
            </div>
          </div>
        </div>
      </div>`;
    }

    function wireOrderCards(container) {
      container.querySelectorAll('.order-status-select').forEach(sel => {
        sel.addEventListener('change', () => updateOrderStatus(sel.dataset.id, sel.value));
      });
      container.querySelectorAll('.btn-print-single').forEach(btn => {
        btn.addEventListener('click', () => openPrintDialog([allOrders.find(o => o.id === btn.dataset.id)]));
      });
      container.querySelectorAll('.btn-toggle-paid').forEach(btn => {
        btn.addEventListener('click', () => setOrderPaid(btn.dataset.id, btn.dataset.paid !== 'true'));
      });
      container.querySelectorAll('.btn-qb-refund').forEach(btn => {
        btn.addEventListener('click', () => refundQbOrder(btn.dataset.id, btn));
      });
    }

    // QuickBooks card orders: full refund to the card, then the order is
    // cancelled (which puts its items back into stock)
    async function refundQbOrder(orderId, btn) {
      const order = allOrders.find(o => o.id === orderId);
      if (!order) return;
      const who = order.customer_name || order.customer_email || 'this customer';
      if (!confirm(`Refund ${fmtUSD.format((order.total_amount || 0) / 100)} to ${who}'s card and cancel the order?`)) return;
      btn.disabled = true; btn.textContent = 'Refunding…';
      try {
        await adminFetch('/api/qb/connect', { method: 'POST', body: JSON.stringify({ action: 'refund', order_id: orderId }) });
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Refund';
        showToast(err.message, true);
        return;
      }
      order.status = 'cancelled';
      order.refunded_at = new Date().toISOString();
      treatMemo.orders = null;
      showToast('Refunded and cancelled');
      applyOrderFilters();
      const detail = document.getElementById('customer-detail-view');
      if (detail && !detail.classList.contains('hidden') && currentCustomerId) showCustomerDetail(currentCustomerId);
    }

    async function setOrderPaid(orderId, paid) {
      const { error } = await sb.from('orders').update({ paid }).eq('id', orderId);
      if (error) { showToast('Couldn’t update payment: ' + error.message, true); return; }
      const order = allOrders.find(o => o.id === orderId);
      if (order) order.paid = paid;
      showToast(paid ? 'Marked paid' : 'Marked unpaid');
      applyOrderFilters();
      const detail = document.getElementById('customer-detail-view');
      if (detail && !detail.classList.contains('hidden') && currentCustomerId) showCustomerDetail(currentCustomerId);
    }

    function applyOrderFilters() {
      const search = (document.getElementById('order-search').value || '').toLowerCase();
      const dateFilter = document.getElementById('order-date-filter').value;
      const statusFilter = document.getElementById('order-status-filter').value;
      const now = new Date();

      filteredOrders = allOrders.filter(o => {
        // Date filter
        if (dateFilter !== 'all') {
          const d = new Date(o.created_at);
          if (dateFilter === 'today') {
            if (d.toDateString() !== now.toDateString()) return false;
          } else if (dateFilter === 'week') {
            const weekAgo = new Date(now); weekAgo.setDate(weekAgo.getDate() - 7);
            if (d < weekAgo) return false;
          } else if (dateFilter === 'month') {
            if (d.getMonth() !== now.getMonth() || d.getFullYear() !== now.getFullYear()) return false;
          }
        }
        // Status filter
        if (statusFilter !== 'all' && o.status !== statusFilter) return false;
        // Search
        if (search) {
          const p = o.profiles;
          const name = p ? `${p.first_name || ''} ${p.last_name || ''}`.toLowerCase() : '';
          const stripeName = (o.customer_name || '').toLowerCase();
          const email = (o.customer_email || '').toLowerCase();
          const id = o.id.toLowerCase();
          const phone = (o.phone || p?.phone || '').toLowerCase();
          if (!name.includes(search) && !stripeName.includes(search) && !email.includes(search) && !id.includes(search) && !phone.includes(search)) return false;
        }
        return true;
      });

      renderAdminOrders();
    }

    function renderAdminOrders() {
      const list = document.getElementById('admin-orders-list');
      const summary = document.getElementById('orders-summary');
      const total = filteredOrders.reduce((s, o) => s + (o.is_test ? 0 : o.total_amount || 0), 0);
      summary.innerHTML = `<span>${filteredOrders.length} order${filteredOrders.length !== 1 ? 's' : ''}</span><span>${fmtUSD.format(total / 100)}</span>`;

      if (!filteredOrders.length) {
        list.innerHTML = '<div class="empty-state">No orders match your filters.</div>';
        return;
      }
      list.innerHTML = filteredOrders.map(orderCardHtml).join('');
      wireOrderCards(list);
    }

    async function updateOrderStatus(orderId, newStatus) {
      const { error } = await sb.from('orders').update({ status: newStatus }).eq('id', orderId);
      if (error) {
        showToast('Status update failed: ' + error.message, true);
        return;
      }
      const order = allOrders.find(o => o.id === orderId);
      if (order) order.status = newStatus;
      treatMemo.orders = null; // a cancelled order can pass the birthday treat to the next one
      showToast(`Order marked as ${newStatus === 'picked_up' ? 'Picked Up' : newStatus}`);
      applyOrderFilters();
    }

    // Wire order filter controls
    document.getElementById('order-search').addEventListener('input', applyOrderFilters);
    document.getElementById('order-date-filter').addEventListener('change', applyOrderFilters);
    document.getElementById('order-status-filter').addEventListener('change', applyOrderFilters);

    // Lazy-load orders tab on first click
    document.querySelector('[data-tab="orders"]')?.addEventListener('click', async () => {
      loadQbPanel();
      if (!ordersLoaded) { ordersLoaded = true; await loadAllOrders(); }
    }, { once: true });

    // ── QuickBooks Payments (Orders tab) ───────────────────────────────────────
    // Shown only once QuickBooks is switched on or its keys are set for this
    // site. Card checkout uses QuickBooks only while it's connected here.
    const fmtDay = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    async function qbAction(action) {
      return adminFetch('/api/qb/connect', { method: 'POST', body: JSON.stringify({ action }) });
    }
    async function loadQbPanel() {
      const panel = document.getElementById('qb-panel');
      let st;
      try { st = await qbAction('status'); } catch { panel.classList.add('hidden'); return; }
      if (!st.configured && st.provider !== 'quickbooks' && !st.sandbox_blocked) { panel.classList.add('hidden'); return; }
      const mode = st.environment === 'production' ? 'Live' : 'Sandbox (test)';
      const checkoutOn = st.provider === 'quickbooks' && st.configured && st.connected;
      let text, button = '';
      if (st.sandbox_blocked) {
        text = `<strong>QuickBooks Payments · Sandbox</strong> can’t take orders on the live site (it moves no real money). Set QB_ENV=production with the live keys to use QuickBooks here. Checkout stays on Stripe.`;
      } else if (!st.configured) {
        text = `<strong>QuickBooks Payments</strong> is switched on, but its keys aren’t set on this site yet. Checkout stays on Stripe.`;
      } else if (!st.connected) {
        text = `<strong>QuickBooks Payments · ${mode}</strong> — not connected. ${st.provider === 'quickbooks' ? 'Checkout stays on Stripe until you connect.' : ''}`;
        button = '<button type="button" class="btn-secondary" id="qb-connect-btn">Connect QuickBooks</button>';
      } else {
        const soon = st.reconnect_by && new Date(st.reconnect_by) - Date.now() < 14 * 86400000;
        text = `<strong>QuickBooks Payments · ${mode}</strong> — connected${st.connected_at ? ' since ' + escHtml(fmtDay(st.connected_at)) : ''}. ` +
          (checkoutOn ? 'Website card payments go through QuickBooks.' : 'Checkout is still set to Stripe.') +
          (soon ? ` <strong>Reconnect before ${escHtml(fmtDay(st.reconnect_by))}.</strong>` : '');
        button = (soon ? '<button type="button" class="btn-secondary" id="qb-connect-btn">Reconnect</button>' : '') +
          '<button type="button" class="btn-ghost-sm" id="qb-disconnect-btn">Disconnect</button>';
      }
      panel.classList.toggle('qb-warn', st.sandbox_blocked || !st.configured || !st.connected);
      panel.innerHTML = `<div>${text}</div>${button ? `<div class="qb-panel-actions">${button}</div>` : ''}`;
      panel.classList.remove('hidden');

      document.getElementById('qb-connect-btn')?.addEventListener('click', async e => {
        e.target.disabled = true;
        try { const { url } = await qbAction('start'); window.location.href = url; }
        catch (err) { e.target.disabled = false; showToast(err.message, true); }
      });
      document.getElementById('qb-disconnect-btn')?.addEventListener('click', async e => {
        if (!confirm('Disconnect QuickBooks? Website card payments will switch back to Stripe Checkout until you connect again.')) return;
        e.target.disabled = true;
        try { await qbAction('disconnect'); showToast('QuickBooks disconnected'); }
        catch (err) { showToast(err.message, true); }
        loadQbPanel();
      });
    }

    // Back from Intuit's "Connect" screen (api/qb/connect.js redirects here)
    {
      const qbResult = new URLSearchParams(window.location.search).get('qb');
      if (qbResult) {
        history.replaceState(null, '', 'admin.html');
        document.querySelector('[data-tab="orders"]')?.click();
        showToast(qbResult === 'connected' ? 'QuickBooks connected' : 'QuickBooks didn’t connect — please try again.', qbResult !== 'connected');
      }
    }

    // Bulk print
    document.getElementById('bulk-print-btn').addEventListener('click', () => {
      openPrintDialog(filteredOrders, true);
    });

    // ── Create Order (manual / on behalf of customer) ──────────────────────────
    let adminProducts = null;
    let adminPickupLocations = null;
    let adminProductDetails = null;

    async function loadAdminOrderAssets() {
      if (!adminProducts) {
        const res = await fetch('/api/stripe/products');
        adminProducts = res.ok ? await res.json() : [];
      }
      if (!adminPickupLocations) {
        const { data } = await sb.from('pickup_locations').select('id, name').eq('active', true).order('sort_order');
        adminPickupLocations = data || [];
      }
      if (!adminProductDetails) {
        const { data } = await sb.from('product_details').select('stripe_product_id, variations');
        adminProductDetails = {};
        (data || []).forEach(row => { adminProductDetails[row.stripe_product_id] = row.variations || []; });
      }
      // This week's menu, listed first in booth order / Sold Today pickers
      const { data: menuRows } = await sb.from('menu_items').select('stripe_product_id');
      adminMenuProductIds = new Set((menuRows || []).map(r => r.stripe_product_id));
    }
    let adminMenuProductIds = new Set();

    // Local calendar date helpers (the iPad's own day, like the Muse app)
    const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    function nextSaturdayIso(from = new Date()) {
      const d = new Date(from); d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7));
      return isoDate(d);
    }
    const fmtPickupDate = iso => iso
      ? new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
      : '';
    // Dollars typed by Christina → cents (null when it isn't a price)
    function dollarsToCents(text) {
      const t = String(text ?? '').replace(/[$,\s]/g, '');
      if (t === '') return null;
      const n = Number(t);
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
    }
    const centsToDollars = c => (c / 100).toFixed(2);
    // One CSV cell. Names come from customers (signups, checkouts), so a value a
    // spreadsheet would run as a formula — even after leading spaces, tabs or
    // line breaks — is prefixed with ' to keep it plain text.
    const csvCell = v => {
      const s = String(v ?? '');
      return `"${(/^[\s]*[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`;
    };
    // Gluten-free lines are flagged on the Prep List (same rule as the Order Sheet)
    const isGfName = name => /gluten\s*free|\bgf\b/i.test(name || '');

    // <option> list: this week's menu first, then the rest of the catalog
    function productOptionsHtml(includeCustom = true) {
      const opt = p => `<option value="${escHtml(p.id)}" data-price="${p.unit_amount || 0}" data-name="${escHtml(p.name)}">${escHtml(p.name)} — ${p.price_formatted || '$?'}</option>`;
      const onMenu = (adminProducts || []).filter(p => adminMenuProductIds.has(p.id));
      const rest = (adminProducts || []).filter(p => !adminMenuProductIds.has(p.id));
      return (onMenu.length ? `<optgroup label="This week’s menu">${onMenu.map(opt).join('')}</optgroup>` : '')
        + (rest.length ? `<optgroup label="${onMenu.length ? 'Everything else' : 'Products'}">${rest.map(opt).join('')}</optgroup>` : '')
        + (includeCustom ? '<optgroup label="Other"><option value="custom" data-price="" data-name="">Custom item (type a name and price)</option></optgroup>' : '');
    }

    // The booth order form lives at the bottom of Sold Today (like the Order
    // Sheet's Pre-Order screen). The Orders tab button jumps there.
    document.getElementById('create-order-btn').addEventListener('click', () => {
      document.querySelector('[data-tab="sold"]')?.click();
      const card = document.getElementById('booth-order-card');
      // Wait for Sold Today to finish loading, then bring the form into view
      const go = () => {
        if (!card.dataset.ready) return setTimeout(go, 100);
        card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        card.querySelector('#co-customer-search')?.focus({ preventScroll: true });
      };
      go();
    });

    function renderBoothOrderForm() {
      const locationOptions = adminPickupLocations.map(loc =>
        `<option value="${escHtml(loc.name)}">${escHtml(loc.name)}</option>`
      ).join('');

      const modal = document.getElementById('booth-order-card');
      modal.innerHTML = `
        <div class="booth-order-panel">
          <div class="modal-header">
            <h3 class="modal-title">New Booth / Phone Order</h3>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:1.25rem">

            <div>
              <label class="admin-label" for="co-customer-search">Customer</label>
              <input type="text" class="admin-input" id="co-customer-search" placeholder="Search existing customers by name or phone…" autocomplete="off" />
              <ul id="co-customer-results" style="list-style:none;margin:0;padding:0;border:1px solid #ddd;border-top:none;border-radius:0 0 6px 6px;display:none;max-height:160px;overflow-y:auto;background:#fff;"></ul>
              <div class="co-grid">
                <input type="text" class="admin-input" id="co-customer-name" placeholder="Full name *" aria-label="Customer name" />
                <input type="tel" class="admin-input" id="co-customer-phone" placeholder="Phone" aria-label="Customer phone" />
                <input type="email" class="admin-input" id="co-customer-email" placeholder="Email (optional)" aria-label="Customer email" />
              </div>
              <input type="hidden" id="co-customer-user-id" />
            </div>

            <div class="co-grid co-grid-2">
              <div>
                <label class="admin-label" for="co-pickup-date">Pickup date</label>
                <input type="date" class="admin-input" id="co-pickup-date" value="${nextSaturdayIso()}" />
              </div>
              <div>
                <label class="admin-label" for="co-pickup-location">Pickup location</label>
                <select class="admin-input" id="co-pickup-location">
                  <option value="">— None / Not specified —</option>
                  ${locationOptions}
                </select>
              </div>
            </div>

            <div>
              <span class="admin-label">Payment</span>
              <div class="co-paid-toggle" role="group" aria-label="Payment">
                <button type="button" class="co-paid-btn" data-paid="false" aria-pressed="false">Unpaid</button>
                <button type="button" class="co-paid-btn active" data-paid="true" aria-pressed="true">Paid</button>
              </div>
            </div>

            <div>
              <label class="admin-label">Items</label>
              <div id="co-items-list" style="display:flex;flex-direction:column;gap:.5rem"></div>
              <button type="button" class="btn-ghost-sm" id="co-add-item-btn" style="margin-top:.5rem">+ Add Item</button>
            </div>

            <div>
              <label class="admin-label" for="co-notes">Notes (optional)</label>
              <input type="text" class="admin-input" id="co-notes" maxlength="500" placeholder="e.g. slice the bread, call when ready" />
            </div>

            <div style="text-align:right;font-weight:600;font-size:.95rem" id="co-total-display">Total: $0.00</div>

          </div>
          <div class="modal-footer">
            <button type="button" class="btn-ghost-sm" id="co-cancel-btn">Clear</button>
            <button type="button" class="btn-secondary" id="co-submit-btn">Create Order</button>
          </div>
        </div>
      `;
      modal.dataset.ready = '1';

      // Product dropdown: this week's menu first, then everything else, then Custom
      const productOptions = productOptionsHtml(true);

      // Payment toggle
      let coPaid = true;
      modal.querySelectorAll('.co-paid-btn').forEach(b => b.addEventListener('click', () => {
        coPaid = b.dataset.paid === 'true';
        modal.querySelectorAll('.co-paid-btn').forEach(x => {
          const on = x === b;
          x.classList.toggle('active', on);
          x.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }));

      function addItemRow(product = null) {
        const row = document.createElement('div');
        row.className = 'co-item-entry';
        row.style.cssText = 'display:flex;flex-direction:column;gap:.25rem';
        row.innerHTML = `
          <div class="co-item-main">
            <select class="admin-input co-product-select" aria-label="Product">
              <option value="">Select product…</option>
              ${productOptions}
            </select>
            <input type="number" class="admin-input co-qty-input" value="1" min="1" max="999" aria-label="Quantity" />
            <label class="co-price-wrap"><span aria-hidden="true">$</span>
              <input type="text" inputmode="decimal" class="admin-input co-price-input" placeholder="0.00" aria-label="Price each" />
            </label>
            <button type="button" class="modal-close" aria-label="Remove item" style="font-size:1rem;line-height:1">×</button>
          </div>
          <div class="co-custom-row" style="display:none">
            <input type="text" class="admin-input co-custom-name" maxlength="200" placeholder="Custom item name *" aria-label="Custom item name" style="width:100%" />
          </div>
          <div class="co-variation-row" style="display:none">
            <select class="admin-input co-variation-select" style="width:100%">
              <option value="" data-delta="0">Select variation…</option>
            </select>
          </div>
        `;
        if (product) {
          const sel = row.querySelector('.co-product-select');
          sel.value = product.id;
          row.querySelector('.co-price-input').value = centsToDollars(product.unit_amount || 0);
        }

        const productSel = row.querySelector('.co-product-select');
        const variationRow = row.querySelector('.co-variation-row');
        const variationSel = row.querySelector('.co-variation-select');
        const priceInput = row.querySelector('.co-price-input');
        const customRow = row.querySelector('.co-custom-row');
        // Price shown is the website price; Christina can type a different one for this line
        const priceDisplay = { set textContent(text) { priceInput.value = String(text).replace(/[$,]/g, ''); } };

        function updateVariations() {
          const productId = productSel.value;
          const isCustom = productId === 'custom';
          customRow.style.display = isCustom ? '' : 'none';
          if (isCustom) {
            variationRow.style.display = 'none';
            priceInput.value = '';
            row.querySelector('.co-custom-name').focus();
            recalcTotal();
            return;
          }
          const basePrice = parseInt(productSel.selectedOptions[0]?.dataset.price || '0', 10);
          const variations = (adminProductDetails || {})[productId] || [];
          // Sold out online (count 0) can still be sold in person, so it's listed
          const active = variations.filter(v => v.available !== false);

          if (active.length > 0) {
            variationSel.innerHTML = '<option value="" data-delta="0">Select variation…</option>' +
              active.map(v => {
                const delta = parseInt(v.price_delta || 0, 10);
                const suffix = delta > 0 ? ` (+${formatPrice(delta)})` : delta < 0 ? ` (${formatPrice(delta)})` : '';
                return `<option value="${escHtml(v.name)}" data-delta="${delta}">${escHtml(v.name)}${escHtml(suffix)}</option>`;
              }).join('');
            variationRow.style.display = '';
          } else {
            variationRow.style.display = 'none';
            variationSel.innerHTML = '<option value="" data-delta="0">Select variation…</option>';
          }

          priceDisplay.textContent = formatPrice(basePrice);
          recalcTotal();
        }

        productSel.addEventListener('change', updateVariations);

        variationSel.addEventListener('change', () => {
          const basePrice = parseInt(productSel.selectedOptions[0]?.dataset.price || '0', 10);
          const delta = parseInt(variationSel.selectedOptions[0]?.dataset.delta || '0', 10);
          priceDisplay.textContent = formatPrice(basePrice + delta);
          recalcTotal();
        });

        row.querySelector('.co-qty-input').addEventListener('input', recalcTotal);
        priceInput.addEventListener('input', recalcTotal);
        row.querySelector('[aria-label="Remove item"]').addEventListener('click', () => {
          row.remove();
          recalcTotal();
        });
        modal.querySelector('#co-items-list').appendChild(row);
        recalcTotal();
      }

      addItemRow();

      modal.querySelector('#co-add-item-btn').addEventListener('click', () => addItemRow());

      function recalcTotal() {
        let cents = 0;
        modal.querySelectorAll('#co-items-list > .co-item-entry').forEach(row => {
          const qty = parseInt(row.querySelector('.co-qty-input').value, 10) || 0;
          cents += (dollarsToCents(row.querySelector('.co-price-input').value) ?? 0) * qty;
        });
        modal.querySelector('#co-total-display').textContent = `Total: ${formatPrice(cents)}`;
      }

      // Customer search with debounce
      let searchTimer;
      modal.querySelector('#co-customer-search').addEventListener('input', e => {
        clearTimeout(searchTimer);
        const q = e.target.value.trim();
        const results = modal.querySelector('#co-customer-results');
        if (q.length < 2) { results.style.display = 'none'; return; }
        searchTimer = setTimeout(async () => {
          const { data } = await sb
            .from('profiles')
            .select('user_id, first_name, last_name, phone')
            .or(`first_name.ilike.%${q}%,last_name.ilike.%${q}%,phone.ilike.%${q}%`)
            .limit(8);
          if (!data || !data.length) { results.style.display = 'none'; return; }
          results.innerHTML = data.map(p => {
            const name = `${p.first_name || ''} ${p.last_name || ''}`.trim() || '(no name)';
            return `<li data-uid="${escHtml(p.user_id)}" data-name="${escHtml(name)}" data-phone="${escHtml(p.phone || '')}" style="padding:.5rem .75rem;cursor:pointer;border-bottom:1px solid #eee">${escHtml(name)}${p.phone ? ' — ' + escHtml(p.phone) : ''}</li>`;
          }).join('');
          results.style.display = 'block';
          results.querySelectorAll('li').forEach(li => {
            li.addEventListener('click', () => {
              if (li.dataset.phone) modal.querySelector('#co-customer-phone').value = li.dataset.phone;
              const known = (customersCache || []).find(c => c.id === li.dataset.uid);
              if (known?.email && !modal.querySelector('#co-customer-email').value) modal.querySelector('#co-customer-email').value = known.email;
              modal.querySelector('#co-customer-name').value = li.dataset.name;
              modal.querySelector('#co-customer-user-id').value = li.dataset.uid;
              modal.querySelector('#co-customer-search').value = li.dataset.name;
              results.style.display = 'none';
            });
          });
        }, 300);
      });

      // Clear: start a fresh, empty order
      modal.querySelector('#co-cancel-btn').addEventListener('click', () => {
        const typed = modal.querySelector('#co-customer-name').value.trim()
          || [...modal.querySelectorAll('.co-product-select')].some(s => s.value);
        if (typed && !confirm('Clear this order and start over?')) return;
        renderBoothOrderForm();
      });

      // Submit
      modal.querySelector('#co-submit-btn').addEventListener('click', async () => {
        const customerName = modal.querySelector('#co-customer-name').value.trim();
        const customerEmail = modal.querySelector('#co-customer-email').value.trim();
        const customerUserId = modal.querySelector('#co-customer-user-id').value.trim() || null;
        const pickupLocationName = modal.querySelector('#co-pickup-location').value || null;

        if (!customerName) {
          showToast('Please enter a customer name', true);
          modal.querySelector('#co-customer-name').focus();
          return;
        }

        const items = [];
        let problem = '';
        modal.querySelectorAll('#co-items-list > .co-item-entry').forEach(row => {
          if (problem) return;
          const sel = row.querySelector('.co-product-select');
          const varSel = row.querySelector('.co-variation-select');
          const qty = parseInt(row.querySelector('.co-qty-input').value, 10) || 0;
          const opt = sel?.selectedOptions[0];
          const varOpt = varSel?.selectedOptions[0];
          if (!sel?.value) { problem = 'Please select a product for every item row'; return; }
          if (qty < 1) { problem = 'Every item needs a quantity'; return; }
          const unitAmount = dollarsToCents(row.querySelector('.co-price-input').value);
          if (unitAmount == null) { problem = 'Every item needs a price — type it on the line'; return; }
          let productName;
          let variationName = '';
          if (sel.value === 'custom') {
            productName = row.querySelector('.co-custom-name').value.trim();
            if (!productName) { problem = 'Type a name for the custom item'; return; }
          } else {
            const variationVisible = row.querySelector('.co-variation-row')?.style.display !== 'none';
            variationName = variationVisible ? (varOpt?.value || '') : '';
            productName = (opt?.dataset.name || sel.value) + (variationName ? ` — ${variationName}` : '');
          }
          items.push({
            stripe_product_id: sel.value,
            product_name: productName,
            variation_name: variationName || null,
            quantity: qty,
            unit_amount: unitAmount,
          });
        });

        if (problem || !items.length) {
          showToast(problem || 'Add at least one item', true);
          return;
        }

        const btn = modal.querySelector('#co-submit-btn');
        btn.disabled = true;
        btn.textContent = 'Creating…';

        try {
          const { data: { session } } = await sb.auth.getSession();
          const res = await fetch('/api/admin/create-order', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${session.access_token}`,
            },
            body: JSON.stringify({
              customer_name: customerName,
              customer_email: customerEmail || null,
              customer_user_id: customerUserId,
              items,
              pickup_location_name: pickupLocationName,
              pickup_date: modal.querySelector('#co-pickup-date').value || null,
              phone: modal.querySelector('#co-customer-phone').value.trim() || null,
              notes: modal.querySelector('#co-notes').value.trim() || null,
              paid: coPaid,
            }),
          });
          if (res.ok) {
            showToast(`Order created for ${customerName}`);
            renderBoothOrderForm();   // empty form, ready for the next customer
            // Orders tab shows it next time it's opened (or now, if it's loaded)
            if (ordersLoaded) await loadAllOrders();
          } else {
            const err = await res.json().catch(() => ({}));
            showToast(err.error || 'Failed to create order', true);
            btn.disabled = false;
            btn.textContent = 'Create Order';
          }
        } catch (e) {
          showToast('Network error — please try again', true);
          btn.disabled = false;
          btn.textContent = 'Create Order';
        }
      });
    }

    // ── Sold Today (walk-up booth sales, from Christina's Order Sheet) ──────────
    // One tap = one sale of one item at the website price (or the "price for
    // next taps" override). Products with flavors/sizes ask which one first.
    // Rows live in booth_sales (admin-only RLS); today = this iPad's date.
    let soldRows = [];          // last 60 days, oldest first
    let soldLoaded = false;
    let soldUserId = null;

    document.querySelector('[data-tab="sold"]')?.addEventListener('click', async () => {
      if (soldLoaded) return;
      soldLoaded = true;
      await loadAdminOrderAssets();
      const { data: { session } } = await sb.auth.getSession();
      soldUserId = session?.user?.id || null;
      renderBoothOrderForm();
      await refreshSold();
      renderSoldTiles();
    });

    async function refreshSold() {
      const since = new Date(); since.setDate(since.getDate() - 60);
      const { data, error } = await sb.from('booth_sales')
        .select('id, sale_date, stripe_product_id, product_name, quantity, unit_amount, created_at')
        .gte('sale_date', isoDate(since))
        .order('created_at', { ascending: true });
      if (error) { showToast('Couldn’t load sales: ' + error.message, true); return; }
      soldRows = data || [];
      renderSoldSummary();
    }

    function soldProducts() {
      const all = document.getElementById('sold-show-all').checked;
      const list = (adminProducts || []).filter(p => all || adminMenuProductIds.has(p.id));
      return list.sort((a, b) => a.name.localeCompare(b.name));
    }

    function renderSoldTiles() {
      const el = document.getElementById('sold-tiles');
      const today = isoDate(new Date());
      const countsById = {};
      soldRows.filter(r => r.sale_date === today).forEach(r => {
        countsById[r.stripe_product_id || 'custom'] = (countsById[r.stripe_product_id || 'custom'] || 0) + r.quantity;
      });
      const products = soldProducts();
      const tile = (id, name, sub, extraClass = '') => `
        <button type="button" class="sold-tile${extraClass}" data-id="${escHtml(id)}" aria-label="Sold one ${escHtml(name)}">
          ${countsById[id] ? `<span class="sold-tile-count">×${countsById[id]} today</span>` : ''}
          <span class="sold-tile-name">${escHtml(name)}${isGfName(name) ? ' <span class="prep-gf">GF</span>' : ''}</span>
          <span class="sold-tile-sub">${escHtml(sub)}</span>
        </button>`;
      el.innerHTML = (products.length ? '' : `<p class="empty-state">${adminMenuProductIds.size ? 'No products match.' : 'This week’s menu is empty — tick “Show all products”.'}</p>`)
        + products.map(p => {
          const variations = activeVariations(p.id);
          return tile(p.id, p.name, variations.length ? `${variations.length} options · from ${p.price_formatted || ''}` : (p.price_formatted || ''));
        }).join('')
        + tile('custom', 'Custom item', 'type a name and price', ' sold-tile-custom');
      el.querySelectorAll('.sold-tile').forEach(btn => btn.addEventListener('click', () => onSoldTap(btn.dataset.id)));
    }

    // Every flavor/size that's switched on — one that's sold out online can
    // still be on the booth table
    function activeVariations(productId) {
      return ((adminProductDetails || {})[productId] || []).filter(v => v.available !== false);
    }

    function soldOverrideCents() {
      return dollarsToCents(document.getElementById('sold-price-override').value);
    }

    function onSoldTap(id) {
      const sheet = document.getElementById('sold-sheet');
      if (id === 'custom') {
        sheet.innerHTML = `
          <div class="sold-sheet-title">Custom item</div>
          <div class="co-grid co-grid-2">
            <input type="text" class="admin-input" id="sold-custom-name" maxlength="200" placeholder="Item name *" aria-label="Custom item name" />
            <span class="co-price-wrap"><span aria-hidden="true">$</span><input type="text" inputmode="decimal" class="admin-input" id="sold-custom-price" placeholder="Price *" aria-label="Custom item price" value="${soldOverrideCents() != null ? centsToDollars(soldOverrideCents()) : ''}" /></span>
          </div>
          <div class="sold-sheet-actions">
            <button type="button" class="btn-ghost-sm" id="sold-sheet-cancel">Cancel</button>
            <button type="button" class="btn-secondary" id="sold-custom-add">Add sale</button>
          </div>`;
        sheet.classList.remove('hidden');
        sheet.querySelector('#sold-custom-name').focus();
        sheet.querySelector('#sold-sheet-cancel').addEventListener('click', closeSoldSheet);
        sheet.querySelector('#sold-custom-add').addEventListener('click', () => {
          const name = sheet.querySelector('#sold-custom-name').value.trim();
          const cents = dollarsToCents(sheet.querySelector('#sold-custom-price').value);
          if (!name) { showToast('Type the item name', true); return; }
          if (cents == null) { showToast('Type the price', true); return; }
          closeSoldSheet();
          recordSale(null, name, cents, null);
        });
        return;
      }
      const product = (adminProducts || []).find(p => p.id === id);
      if (!product) return;
      const variations = activeVariations(id);
      if (!variations.length) {
        closeSoldSheet();
        recordSale(id, product.name, soldOverrideCents() ?? (product.unit_amount || 0), null);
        return;
      }
      sheet.innerHTML = `
        <div class="sold-sheet-title">${escHtml(product.name)} — which one?</div>
        <div class="sold-variations">${variations.map((v, i) => {
          const cents = soldOverrideCents() ?? ((product.unit_amount || 0) + (parseInt(v.price_delta || 0, 10) || 0));
          return `<button type="button" class="sold-variation" data-i="${i}">${escHtml(v.name)}<span>${formatPrice(cents)}</span></button>`;
        }).join('')}</div>
        <div class="sold-sheet-actions"><button type="button" class="btn-ghost-sm" id="sold-sheet-cancel">Cancel</button></div>`;
      sheet.classList.remove('hidden');
      sheet.querySelector('#sold-sheet-cancel').addEventListener('click', closeSoldSheet);
      sheet.querySelectorAll('.sold-variation').forEach(btn => btn.addEventListener('click', () => {
        const v = variations[parseInt(btn.dataset.i, 10)];
        const cents = soldOverrideCents() ?? ((product.unit_amount || 0) + (parseInt(v.price_delta || 0, 10) || 0));
        closeSoldSheet();
        recordSale(id, `${product.name} — ${v.name}`, cents, v.name);
      }));
      sheet.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function closeSoldSheet() {
      const sheet = document.getElementById('sold-sheet');
      sheet.classList.add('hidden');
      sheet.replaceChildren();
    }

    // Saving the sale counts down item availability (database trigger);
    // Undo deletes the row and puts the item back.
    async function recordSale(productId, productName, unitAmount, variationName) {
      const { data, error } = await sb.from('booth_sales').insert({
        sale_date: isoDate(new Date()),
        stripe_product_id: productId,
        variation_name: variationName || null,
        product_name: productName,
        quantity: 1,
        unit_amount: unitAmount,
        created_by: soldUserId,
      }).select('id, sale_date, stripe_product_id, product_name, quantity, unit_amount, created_at').single();
      if (error) { showToast('Sale not saved: ' + error.message, true); return; }
      soldRows.push(data);
      renderSoldSummary();
      renderSoldTiles();
      showToast(`Sold: ${productName} · ${formatPrice(unitAmount)}`);
    }

    async function undoLastSale() {
      const today = isoDate(new Date());
      const last = [...soldRows].reverse().find(r => r.sale_date === today);
      if (!last) return;
      const btn = document.getElementById('sold-undo');
      btn.disabled = true;
      const { error } = await sb.from('booth_sales').delete().eq('id', last.id);
      if (error) { showToast('Couldn’t undo: ' + error.message, true); renderSoldSummary(); return; }
      soldRows = soldRows.filter(r => r.id !== last.id);
      renderSoldSummary();
      renderSoldTiles();
      showToast(`Removed: ${last.product_name}`);
    }

    function groupSales(rows) {
      const map = new Map();
      rows.forEach(r => {
        const cur = map.get(r.product_name) || { name: r.product_name, qty: 0, cents: 0 };
        cur.qty += r.quantity;
        cur.cents += r.quantity * r.unit_amount;
        map.set(r.product_name, cur);
      });
      return [...map.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
    }

    function renderSoldSummary() {
      const today = isoDate(new Date());
      const todays = soldRows.filter(r => r.sale_date === today);
      const totalCents = todays.reduce((s, r) => s + r.quantity * r.unit_amount, 0);
      const items = todays.reduce((s, r) => s + r.quantity, 0);
      document.getElementById('sold-hero-label').textContent = `Sold today · ${fmtPickupDate(today)}`;
      document.getElementById('sold-total').textContent = formatPrice(totalCents);
      document.getElementById('sold-count').textContent = `${items} item${items !== 1 ? 's' : ''} sold`;
      document.getElementById('sold-undo').disabled = !todays.length;

      const counts = groupSales(todays);
      document.getElementById('sold-counts').innerHTML = counts.length
        ? `<table class="analytics-table"><tbody>${counts.map(c => `<tr><td>${escHtml(c.name)}${isGfName(c.name) ? ' <span class="prep-gf">GF</span>' : ''}</td><td class="num-col">× ${c.qty}</td><td class="num-col">${formatPrice(c.cents)}</td></tr>`).join('')}</tbody></table>`
          + (todays.length ? `<p class="sold-last">Last tap: ${escHtml(todays[todays.length - 1].product_name)} · ${formatPrice(todays[todays.length - 1].unit_amount)}</p>` : '')
        : '<p class="empty-state">No walk-up sales yet today — tap a product above for each sale.</p>';

      const byDay = new Map();
      soldRows.filter(r => r.sale_date !== today).forEach(r => {
        const arr = byDay.get(r.sale_date) || [];
        arr.push(r);
        byDay.set(r.sale_date, arr);
      });
      const days = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]));
      document.getElementById('sold-past').innerHTML = days.length
        ? days.map(([date, rows]) => {
          const cents = rows.reduce((s, r) => s + r.quantity * r.unit_amount, 0);
          return `<div class="sold-past-day"><div class="sold-past-head"><strong>${escHtml(fmtPickupDate(date))}</strong><span>${formatPrice(cents)}</span></div>
            <div class="sold-past-items">${groupSales(rows).map(c => `${escHtml(c.name)} ×${c.qty}`).join(' · ')}</div></div>`;
        }).join('')
        : '<p class="empty-state">No earlier days yet (last 60 days are shown).</p>';
    }

    document.getElementById('sold-undo').addEventListener('click', undoLastSale);
    document.getElementById('sold-show-all').addEventListener('change', renderSoldTiles);
    document.getElementById('sold-price-override').addEventListener('change', renderSoldTiles);

    // ── Print Dialog ───────────────────────────────────────────────────────────
    let printOrders = [];
    let printIsBulk = false;

    function openPrintDialog(orders, bulk = false) {
      // Bulk printing skips TEST (sandbox) orders so they never get baked; a
      // single TEST ticket can still be printed and says TEST on it
      printOrders = orders.filter(Boolean).filter(o => !bulk || !o.is_test);
      printIsBulk = bulk;
      const modal = document.getElementById('print-modal');
      const typeFilters = document.getElementById('print-type-filters');

      if (bulk) {
        typeFilters.classList.remove('hidden');
        const counts = { paid: 0, fulfilled: 0, cancelled: 0 };
        printOrders.forEach(o => { if (counts[o.status] !== undefined) counts[o.status]++; });
        document.getElementById('print-paid-count').textContent = counts.paid;
        document.getElementById('print-fulfilled-count').textContent = counts.fulfilled;
        document.getElementById('print-cancelled-count').textContent = counts.cancelled;
      } else {
        typeFilters.classList.add('hidden');
      }

      modal.classList.remove('hidden');
    }

    document.getElementById('print-cancel').addEventListener('click', () => {
      document.getElementById('print-modal').classList.add('hidden');
    });

    // Toggle custom fields visibility
    document.querySelectorAll('input[name="print-detail"]').forEach(r => {
      r.addEventListener('change', () => {
        document.getElementById('print-custom-fields').classList.toggle('hidden', !(r.value === 'custom' && r.checked));
      });
    });

    document.getElementById('print-go').addEventListener('click', () => {
      const size = document.getElementById('print-ticket-size').value;
      const detailMode = document.querySelector('input[name="print-detail"]:checked').value;
      let fields = { name: true, phone: true, items: true, prices: true, orderId: true, date: true };
      if (detailMode === 'custom') {
        fields = {};
        document.querySelectorAll('#print-custom-fields input[type="checkbox"]').forEach(cb => {
          fields[cb.dataset.field] = cb.checked;
        });
      }

      let orders = [...printOrders];
      if (printIsBulk) {
        const allowedStatuses = [];
        if (document.getElementById('print-paid').checked) allowedStatuses.push('paid');
        if (document.getElementById('print-fulfilled').checked) allowedStatuses.push('fulfilled');
        if (document.getElementById('print-cancelled').checked) allowedStatuses.push('cancelled');
        orders = orders.filter(o => allowedStatuses.includes(o.status));
      }

      if (!orders.length) { showToast('No orders to print', true); return; }
      printTickets(orders, size, fields);
      document.getElementById('print-modal').classList.add('hidden');
    });

    // Page sizes for @page CSS injection (width x height)
    const pageSizes = {
      '4x6': '4in 6in', '4x5': '4in 5in', '4x4': '4in 4in',
      '3x5': '3in 5in', '3x4': '3in 4in',
      'letter': '8.5in 11in'
    };

    function setPageSize(size) {
      let el = document.getElementById('print-page-style');
      if (!el) { el = document.createElement('style'); el.id = 'print-page-style'; document.head.appendChild(el); }
      const dim = pageSizes[size] || pageSizes.letter;
      el.textContent = `@media print { @page { size: ${dim}; margin: 0; } }`;
    }

    function printTickets(orders, size, fields) {
      const area = document.getElementById('print-area');
      area.className = `print-area print-size-${size}`;
      setPageSize(size);

      const tickets = orders.map(order => {
        const p = order.profiles;
        const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || order.customer_name || 'Customer' : order.customer_name || 'Customer';
        const phone = order.phone || p?.phone || '';
        const date = order.pickup_date
          ? `Pickup ${fmtPickupDate(order.pickup_date)}`
          : new Date(order.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        const items = (order.order_items || []);
        const total = (order.total_amount || 0) / 100;
        // Booth orders can be unpaid — the ticket must say so (Order Sheet rule)
        const statusLabel = order.is_test ? 'TEST — DO NOT FILL'
          : order.paid === false ? 'UNPAID'
          : order.status === 'picked_up' ? 'Picked Up' : (order.status || 'paid').charAt(0).toUpperCase() + (order.status || 'paid').slice(1);

        const ticket = document.createElement('div');
        ticket.className = 'print-ticket';

        const brand = document.createElement('div');
        brand.className = 'ticket-brand';
        brand.textContent = 'BLOOMIN\' ACRES';
        ticket.appendChild(brand);

        if (fields.orderId) {
          const oid = document.createElement('div');
          oid.className = 'ticket-order-id';
          oid.textContent = `Order #${order.id.slice(0,8)}`;
          ticket.appendChild(oid);
        }

        ticket.appendChild(createDivider());

        if (fields.name) {
          const cust = document.createElement('div');
          cust.className = 'ticket-customer';
          cust.textContent = name;
          ticket.appendChild(cust);
        }
        if (fields.phone && phone) {
          const ph = document.createElement('div');
          ph.className = 'ticket-phone';
          ph.textContent = phone;
          ticket.appendChild(ph);
        }
        if (fields.date) {
          const dt = document.createElement('div');
          dt.className = 'ticket-date';
          dt.textContent = `${date} \u00B7 ${statusLabel}`;
          ticket.appendChild(dt);
        }
        if (order.pickup_location_name) {
          const loc = document.createElement('div');
          loc.className = 'ticket-pickup-location';
          loc.textContent = `Pickup: ${order.pickup_location_name}`;
          ticket.appendChild(loc);
        }
        const flags = orderFlags(order);
        if (flags.member) {
          const club = document.createElement('div');
          club.className = 'ticket-club';
          club.textContent = flags.birthday ? 'CLUB MEMBER · BIRTHDAY TREAT — add 1 free item' : 'CLUB MEMBER';
          ticket.appendChild(club);
        }
        if (fields.items) {
          ticket.appendChild(createDivider());
          items.forEach(i => {
            const row = document.createElement('div');
            row.className = 'ticket-item';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = `${i.quantity}\u00D7 ${i.product_name || i.stripe_product_id}`;
            row.appendChild(nameSpan);
            if (fields.prices) {
              const priceSpan = document.createElement('span');
              priceSpan.textContent = fmtUSD.format((i.unit_amount * i.quantity) / 100);
              row.appendChild(priceSpan);
            }
            ticket.appendChild(row);
          });
          if (fields.prices) {
            ticket.appendChild(createDivider());
            const totalRow = document.createElement('div');
            totalRow.className = 'ticket-total';
            const totalLabel = document.createElement('strong');
            totalLabel.textContent = 'TOTAL';
            const totalVal = document.createElement('strong');
            totalVal.textContent = fmtUSD.format(total);
            totalRow.appendChild(totalLabel);
            totalRow.appendChild(totalVal);
            ticket.appendChild(totalRow);
          }
        }
        if (order.notes) {
          ticket.appendChild(createDivider());
          const note = document.createElement('div');
          note.className = 'ticket-notes';
          note.textContent = `Note: ${order.notes}`;
          ticket.appendChild(note);
        }
        return ticket;
      });

      area.replaceChildren(...tickets);
      setTimeout(() => window.print(), 100);
    }

    function createDivider() {
      const d = document.createElement('div');
      d.className = 'ticket-divider';
      return d;
    }

    // ── Prep List ─────────────────────────────────────────────────────────────
    // Production sheet (Order Sheet "Prep List"): orders still to fill, grouped
    // by pickup date + location, with per-product bake totals and GF flagged.
    // Website orders don't carry a pickup date \u2014 they're delivered/picked up the
    // Saturday after they're placed (Christina: deliveries are Saturday afternoon).
    let prepGroupsCache = [];
    function orderPickupDate(o) {
      return o.pickup_date || nextSaturdayIso(new Date(o.created_at));
    }
    function buildPrepGroups(orders) {
      const groups = new Map();
      orders.forEach(o => {
        const date = orderPickupDate(o);
        const location = o.pickup_location_name || 'No pickup location';
        const key = `${date}|${location}`;
        const g = groups.get(key) || { date, location, orders: 0, derived: false, items: new Map() };
        g.orders += 1;
        if (!o.pickup_date) g.derived = true;
        (o.order_items || []).forEach(item => {
          const name = item.product_name || item.stripe_product_id;
          const cur = g.items.get(name) || { name, qty: 0, gf: isGfName(name) };
          cur.qty += item.quantity;
          g.items.set(name, cur);
        });
        groups.set(key, g);
      });
      return [...groups.values()]
        .map(g => ({ ...g, items: [...g.items.values()].sort((a, b) => a.name.localeCompare(b.name)) }))
        .sort((a, b) => a.date.localeCompare(b.date) || a.location.localeCompare(b.location));
    }

    document.getElementById('prep-list-btn').addEventListener('click', () => {
      const orders = filteredOrders.filter(o => o.status !== 'cancelled' && o.status !== 'picked_up' && !o.is_test);
      if (!orders.length) { showToast('Nothing to prep \u2014 no open orders in this view', true); return; }
      prepGroupsCache = buildPrepGroups(orders);

      const body = document.getElementById('prep-list-body');
      const frag = document.createDocumentFragment();
      prepGroupsCache.forEach(g => {
        const section = document.createElement('section');
        section.className = 'prep-group';
        const h = document.createElement('h4');
        h.className = 'prep-group-title';
        h.textContent = `${fmtPickupDate(g.date)} \u00b7 ${g.location}`;
        const sub = document.createElement('div');
        sub.className = 'prep-group-sub';
        sub.textContent = `${g.orders} open order${g.orders !== 1 ? 's' : ''}${g.derived ? ' \u00b7 website orders shown on the Saturday after they were placed' : ''}`;
        const table = document.createElement('table');
        const tbody = document.createElement('tbody');
        let groupTotal = 0;
        g.items.forEach(item => {
          const row = document.createElement('tr');
          const tdName = document.createElement('td');
          tdName.className = 'prep-product-name';
          tdName.textContent = item.name;
          if (item.gf) {
            const gf = document.createElement('span');
            gf.className = 'prep-gf';
            gf.textContent = 'GF';
            tdName.appendChild(gf);
          }
          const tdQty = document.createElement('td');
          tdQty.textContent = `\u00d7 ${item.qty}`;
          row.append(tdName, tdQty);
          tbody.appendChild(row);
          groupTotal += item.qty;
        });
        const totalRow = document.createElement('tr');
        totalRow.className = 'prep-total-row';
        const tdTotalLabel = document.createElement('td');
        tdTotalLabel.textContent = 'Total items';
        const tdTotalVal = document.createElement('td');
        tdTotalVal.textContent = groupTotal;
        totalRow.append(tdTotalLabel, tdTotalVal);
        tbody.appendChild(totalRow);
        table.appendChild(tbody);
        section.append(h, sub, table);
        frag.appendChild(section);
      });
      body.replaceChildren(frag);

      const dateFilter = document.getElementById('order-date-filter');
      const label = dateFilter.options[dateFilter.selectedIndex].text;
      document.getElementById('prep-date-label').textContent =
        `${label} \u2014 ${orders.length} open order${orders.length !== 1 ? 's' : ''} (picked-up and cancelled orders left out)`;

      document.getElementById('prep-modal').classList.remove('hidden');
    });

    // Close: Done, the X, tapping outside the card, or Escape
    const closePrep = () => document.getElementById('prep-modal').classList.add('hidden');
    document.getElementById('prep-close').addEventListener('click', closePrep);
    document.getElementById('prep-close-x').addEventListener('click', closePrep);
    document.getElementById('prep-modal').addEventListener('click', e => {
      if (e.target.id === 'prep-modal') closePrep();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !document.getElementById('prep-modal').classList.contains('hidden')) closePrep();
    });

    // Print prep list
    document.getElementById('prep-print-btn').addEventListener('click', () => {
      const area = document.getElementById('print-area');
      area.className = 'print-area';
      setPageSize('letter');

      const dateLabel = document.getElementById('prep-date-label').textContent;
      const wrapper = document.createElement('div');
      wrapper.className = 'prep-list-printable';

      const header = document.createElement('div');
      header.className = 'prep-print-header';
      header.textContent = 'Bloomin\' Acres \u2014 Prep List';
      wrapper.appendChild(header);

      const dateLine = document.createElement('div');
      dateLine.className = 'prep-print-date';
      dateLine.textContent = dateLabel;
      wrapper.appendChild(dateLine);

      // Clone every pickup group from the modal
      document.querySelectorAll('#prep-list-body .prep-group').forEach(g => wrapper.appendChild(g.cloneNode(true)));

      area.replaceChildren(wrapper);
      setTimeout(() => window.print(), 100);
    });

    // Download prep list as CSV
    document.getElementById('prep-download-btn').addEventListener('click', () => {
      const rows = [['Pickup date', 'Location', 'Product', 'Quantity', 'Gluten free']];
      prepGroupsCache.forEach(g => g.items.forEach(item => {
        rows.push([g.date, g.location, item.name, String(item.qty), item.gf ? 'GF' : '']);
      }));
      const csv = rows.map(r => r.map(csvCell).join(',')).join('\n');
      const blob = new Blob([csv], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const dateFilter = document.getElementById('order-date-filter');
      a.download = `prep-list-${dateFilter.value}-${new Date().toISOString().slice(0,10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    });

    // ── Analytics ──────────────────────────────────────────────────────────────
    let analyticsLoaded = false;
    let analyticsPeriod = 'month';
    let analyticsData = { orders: [], members: [], referralUses: [], profileMap: {} };

    // Lazy-load analytics on first click
    document.querySelector('[data-tab="analytics"]')?.addEventListener('click', async () => {
      if (!analyticsLoaded) { analyticsLoaded = true; await loadAnalytics(); }
    }, { once: true });

    // Period selector
    document.querySelectorAll('.period-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.period-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        analyticsPeriod = btn.dataset.period;
        const customRange = document.getElementById('custom-range');
        customRange.classList.toggle('hidden', analyticsPeriod !== 'custom');
        if (analyticsPeriod !== 'custom') renderAnalytics();
      });
    });

    document.getElementById('apply-range')?.addEventListener('click', () => renderAnalytics());

    function getDateRange() {
      const now = new Date();
      let start, end;
      if (analyticsPeriod === 'week') {
        start = new Date(now); start.setDate(start.getDate() - start.getDay() + 1); // Monday
        start.setHours(0,0,0,0);
        end = new Date(start); end.setDate(end.getDate() + 6); end.setHours(23,59,59,999);
      } else if (analyticsPeriod === 'month') {
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      } else {
        start = new Date(document.getElementById('range-start').value || now);
        end = new Date(document.getElementById('range-end').value || now);
        start.setHours(0,0,0,0);
        end.setHours(23,59,59,999);
      }
      return { start, end };
    }

    async function loadAnalytics() {
      const [ordersRes, membersRes, refUsesRes, salesRes] = await Promise.all([
        sb.from('orders').select('*, order_items(*)').order('created_at', { ascending: false }),
        sb.from('club_members').select('*'),
        sb.from('referral_uses').select('*'),
        sb.from('booth_sales').select('sale_date, quantity, unit_amount'),
      ]);
      analyticsData.orders = (ordersRes.data || []).filter(o => !o.is_test); // QuickBooks sandbox payments
      analyticsData.members = membersRes.data || [];
      analyticsData.referralUses = refUsesRes.data || [];
      analyticsData.boothSales = salesRes.error ? [] : (salesRes.data || []);

      // Fetch profiles for analytics customer insights
      const userIds = [...new Set(analyticsData.orders.map(o => o.user_id))];
      if (userIds.length) {
        const { data: profiles } = await sb.from('profiles').select('user_id, first_name, last_name').in('user_id', userIds);
        (profiles || []).forEach(p => { analyticsData.profileMap[p.user_id] = p; });
      }

      renderAnalytics();
    }

    function renderAnalytics() {
      const { start, end } = getDateRange();
      const periodOrders = analyticsData.orders.filter(o => {
        const d = new Date(o.created_at);
        return d >= start && d <= end && o.status !== 'cancelled';
      });
      const allPeriodOrders = analyticsData.orders.filter(o => {
        const d = new Date(o.created_at);
        return d >= start && d <= end;
      });

      // KPIs
      const revenue = periodOrders.reduce((s, o) => s + (o.total_amount || 0), 0);
      const orderCount = periodOrders.length;
      const aov = orderCount ? revenue / orderCount : 0;
      const activeMembers = analyticsData.members.filter(m => m.status === 'active').length;

      document.getElementById('kpi-revenue').textContent = fmtUSD.format(revenue / 100);
      document.getElementById('kpi-orders').textContent = orderCount;
      document.getElementById('kpi-aov').textContent = fmtUSD.format(aov / 100);
      document.getElementById('kpi-members').textContent = activeMembers;

      renderSalesChannels(periodOrders, start, end);
      renderRevenueChart(periodOrders, start, end);
      renderTopProducts(periodOrders, revenue);
      renderStatusBreakdown(allPeriodOrders);
      renderCustomerInsights(periodOrders, start, end);
      renderClubStats(start, end);
    }

    // Website vs booth (Order Sheet analytics): booth = pre-orders entered in the
    // admin plus Sold Today walk-up sales. Order totals above stay orders-only.
    function renderSalesChannels(orders, start, end) {
      const el = document.getElementById('sales-channels');
      if (!el) return;
      const startIso = isoDate(start), endIso = isoDate(end);
      const sum = list => list.reduce((s, o) => s + (o.total_amount || 0), 0);
      const website = orders.filter(o => o.source !== 'booth');
      const booth = orders.filter(o => o.source === 'booth');
      const walkUp = (analyticsData.boothSales || []).filter(s => s.sale_date >= startIso && s.sale_date <= endIso);
      const walkUpCents = walkUp.reduce((s, r) => s + r.quantity * r.unit_amount, 0);
      const walkUpItems = walkUp.reduce((s, r) => s + r.quantity, 0);
      const unpaid = booth.filter(o => o.paid === false && o.status !== 'picked_up');
      const card = (label, value, sub) => `<div class="insight-card"><div class="insight-value">${value}</div><div class="insight-label">${label}</div>${sub ? `<div class="insight-sub">${sub}</div>` : ''}</div>`;
      el.innerHTML =
        card('Website orders', fmtUSD.format(sum(website) / 100), `${website.length} order${website.length !== 1 ? 's' : ''}`)
        + card('Booth pre-orders', fmtUSD.format(sum(booth) / 100), `${booth.length} order${booth.length !== 1 ? 's' : ''}`)
        + card('Walk-up sales', fmtUSD.format(walkUpCents / 100), `${walkUpItems} item${walkUpItems !== 1 ? 's' : ''} · Sold Today`)
        + card('All sales', fmtUSD.format((sum(orders) + walkUpCents) / 100), unpaid.length ? `${unpaid.length} booth order${unpaid.length !== 1 ? 's' : ''} unpaid (${fmtUSD.format(sum(unpaid) / 100)})` : 'orders + walk-up');
    }

    function renderRevenueChart(orders, start, end) {
      const container = document.getElementById('revenue-chart');
      const days = {};
      const d = new Date(start);
      while (d <= end) {
        days[d.toISOString().slice(0,10)] = 0;
        d.setDate(d.getDate() + 1);
      }
      orders.forEach(o => {
        const key = new Date(o.created_at).toISOString().slice(0,10);
        if (days[key] !== undefined) days[key] += (o.total_amount || 0) / 100;
      });

      const entries = Object.entries(days);
      const max = Math.max(...entries.map(e => e[1]), 1);

      const dense = entries.length > 14;
      container.innerHTML = `<div class="chart-bars${dense ? ' chart-bars-dense' : ''}">${entries.map(([date, val]) => {
        const pct = (val / max) * 100;
        const label = new Date(date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        return `<div class="chart-bar-col" title="${label}: ${fmtUSD.format(val)}">
          <div class="chart-bar-value">${val > 0 ? fmtUSD.format(val) : ''}</div>
          <div class="chart-bar" style="--bar-h:${Math.max(pct, 2)}%"></div>
          <div class="chart-bar-label">${!dense ? label : ''}</div>
        </div>`;
      }).join('')}</div>`;
    }

    function renderTopProducts(orders, totalRevenue) {
      const tbody = document.getElementById('top-products-tbody');
      const products = {};
      orders.forEach(o => {
        (o.order_items || []).forEach(i => {
          const name = i.product_name || i.stripe_product_id;
          if (!products[name]) products[name] = { qty: 0, revenue: 0 };
          products[name].qty += i.quantity;
          products[name].revenue += i.unit_amount * i.quantity;
        });
      });

      const sorted = Object.entries(products).sort((a, b) => b[1].qty - a[1].qty);
      if (!sorted.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="club-table-empty">No product data for this period.</td></tr>';
        return;
      }
      tbody.innerHTML = sorted.map(([name, d]) => {
        const pct = totalRevenue ? ((d.revenue / totalRevenue) * 100).toFixed(1) : '0.0';
        return `<tr><td>${escHtml(name)}</td><td class="num-col">${d.qty}</td><td class="num-col">${fmtUSD.format(d.revenue / 100)}</td><td class="num-col">${pct}%</td></tr>`;
      }).join('');
    }

    function renderStatusBreakdown(orders) {
      const el = document.getElementById('status-breakdown');
      const counts = { paid: 0, fulfilled: 0, picked_up: 0, cancelled: 0 };
      orders.forEach(o => { if (counts[o.status] !== undefined) counts[o.status]++; });
      el.innerHTML = Object.entries(counts).map(([status, count]) => {
        const label = status === 'picked_up' ? 'Picked Up' : status.charAt(0).toUpperCase() + status.slice(1);
        return `<div class="status-stat"><div class="status-stat-count">${count}</div><div class="status-stat-label status-color-${status}">${label}</div></div>`;
      }).join('');
    }

    function renderCustomerInsights(orders, start, end) {
      const el = document.getElementById('customer-insights');
      // Group orders by user
      const userOrders = {};
      analyticsData.orders.forEach(o => {
        if (!userOrders[o.user_id]) userOrders[o.user_id] = [];
        userOrders[o.user_id].push(o);
      });

      const periodUserIds = new Set(orders.map(o => o.user_id));
      let newCustomers = 0, repeatCustomers = 0;
      const spendByUser = {};

      periodUserIds.forEach(uid => {
        const all = userOrders[uid] || [];
        const firstOrder = all.reduce((min, o) => new Date(o.created_at) < new Date(min.created_at) ? o : min, all[0]);
        const firstDate = new Date(firstOrder.created_at);
        if (firstDate >= start && firstDate <= end) newCustomers++;
        if (all.length >= 2) repeatCustomers++;
        spendByUser[uid] = orders.filter(o => o.user_id === uid).reduce((s, o) => s + (o.total_amount || 0), 0);
      });

      const topCustomers = Object.entries(spendByUser).sort((a, b) => b[1] - a[1]).slice(0, 5);

      el.innerHTML = `
        <div class="insight-card"><div class="insight-value">${newCustomers}</div><div class="insight-label">New Customers</div></div>
        <div class="insight-card"><div class="insight-value">${repeatCustomers}</div><div class="insight-label">Repeat Customers</div></div>
        <div class="insight-card insight-card-wide">
          <div class="insight-label">Top Customers</div>
          ${topCustomers.length ? topCustomers.map(([uid, spend]) => {
            const p = analyticsData.profileMap[uid];
            const userOrders = orders.filter(o => o.user_id === uid);
            const stripeName = userOrders.find(o => o.customer_name)?.customer_name;
            const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || stripeName || uid.slice(0,8) : stripeName || uid.slice(0,8);
            return `<div class="top-customer-row"><span>${escHtml(name)}</span><span>${fmtUSD.format(spend / 100)}</span></div>`;
          }).join('') : '<div class="grid-message">No data</div>'}
        </div>`;
    }

    function renderClubStats(start, end) {
      const el = document.getElementById('club-stats');
      const members = analyticsData.members;
      const active = members.filter(m => m.status === 'active').length;
      const newSignups = members.filter(m => {
        const d = new Date(m.started_at);
        return d >= start && d <= end;
      }).length;
      const churned = members.filter(m => {
        if (m.status !== 'cancelled') return false;
        const d = new Date(m.cancelled_at || m.started_at);
        return d >= start && d <= end;
      }).length;
      const periodReferrals = analyticsData.referralUses.filter(r => {
        const d = new Date(r.used_at || r.created_at);
        return d >= start && d <= end;
      }).length;

      el.innerHTML = `
        <div class="insight-card"><div class="insight-value">${active}</div><div class="insight-label">Active Members</div></div>
        <div class="insight-card"><div class="insight-value">${newSignups}</div><div class="insight-label">New Signups</div></div>
        <div class="insight-card"><div class="insight-value">${churned}</div><div class="insight-label">Churned</div></div>
        <div class="insight-card"><div class="insight-value">${periodReferrals}</div><div class="insight-label">Referrals</div></div>`;
    }

    // ── Testimonials ──────────────────────────────────────────────────────
    let testimonials = [];
    let testimonialsLoaded = false;

    let pendingReviews = [];

    async function loadTestimonials() {
      const { data, error } = await sb.from('testimonials').select('*').order('sort_order');
      if (error) { showToast('Failed to load testimonials', true); return; }
      const all = data || [];
      testimonials = all.filter(t => t.status !== 'pending');
      pendingReviews = all.filter(t => t.status === 'pending');
      renderTestimonialsList();
      renderPendingReviews();
    }

    function renderTestimonialsList() {
      const list = document.getElementById('testimonials-admin-list');
      if (!list) return;
      list.textContent = '';

      if (testimonials.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No testimonials yet. Add one above.';
        list.appendChild(empty);
        return;
      }

      testimonials.forEach((t, idx) => {
        const row = document.createElement('div');
        row.className = 'testimonial-admin-row';
        if (!t.visible) row.classList.add('testimonial-hidden');

        // Reorder buttons
        const controls = document.createElement('div');
        controls.className = 'testimonial-admin-controls';

        if (idx > 0) {
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'btn-ghost btn-sm';
          upBtn.textContent = '\u2191';
          upBtn.title = 'Move up';
          upBtn.addEventListener('click', () => reorderTestimonial(idx, idx - 1));
          controls.appendChild(upBtn);
        }
        if (idx < testimonials.length - 1) {
          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'btn-ghost btn-sm';
          downBtn.textContent = '\u2193';
          downBtn.title = 'Move down';
          downBtn.addEventListener('click', () => reorderTestimonial(idx, idx + 1));
          controls.appendChild(downBtn);
        }
        row.appendChild(controls);

        // Content
        const content = document.createElement('div');
        content.className = 'testimonial-admin-content';
        const q = document.createElement('p');
        q.className = 'testimonial-admin-quote';
        q.textContent = '\u201C' + t.quote + '\u201D';
        content.appendChild(q);
        if (t.rating) {
          const stars = document.createElement('span');
          stars.className = 'testimonial-admin-stars';
          stars.textContent = '\u2605'.repeat(t.rating) + '\u2606'.repeat(5 - t.rating);
          content.appendChild(stars);
        }
        const author = document.createElement('span');
        author.className = 'testimonial-admin-author';
        author.textContent = '\u2014 ' + t.author_name + (t.author_title ? ', ' + t.author_title : '');
        content.appendChild(author);
        row.appendChild(content);

        // Actions
        const actions = document.createElement('div');
        actions.className = 'testimonial-admin-actions';

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn-ghost btn-sm';
        toggleBtn.textContent = t.visible ? 'Hide' : 'Show';
        toggleBtn.addEventListener('click', () => toggleTestimonial(t.id, !t.visible));
        actions.appendChild(toggleBtn);

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'btn-ghost btn-sm btn-danger';
        deleteBtn.textContent = 'Delete';
        deleteBtn.addEventListener('click', () => deleteTestimonial(t.id));
        actions.appendChild(deleteBtn);

        row.appendChild(actions);
        list.appendChild(row);
      });
    }

    function renderPendingReviews() {
      const list = document.getElementById('testimonials-pending-list');
      if (!list) return;
      list.textContent = '';

      if (pendingReviews.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No pending reviews.';
        list.appendChild(empty);
        return;
      }

      pendingReviews.forEach(t => {
        const row = document.createElement('div');
        row.className = 'testimonial-admin-row testimonial-pending';

        const content = document.createElement('div');
        content.className = 'testimonial-admin-content';

        if (t.rating) {
          const stars = document.createElement('span');
          stars.className = 'testimonial-admin-stars';
          stars.textContent = '\u2605'.repeat(t.rating) + '\u2606'.repeat(5 - t.rating);
          content.appendChild(stars);
        }

        const q = document.createElement('p');
        q.className = 'testimonial-admin-quote';
        q.textContent = '\u201C' + t.quote + '\u201D';
        content.appendChild(q);

        const author = document.createElement('span');
        author.className = 'testimonial-admin-author';
        author.textContent = '\u2014 ' + t.author_name + (t.author_title ? ', ' + t.author_title : '');
        content.appendChild(author);

        row.appendChild(content);

        const actions = document.createElement('div');
        actions.className = 'testimonial-admin-actions';

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'btn-secondary btn-sm';
        approveBtn.textContent = 'Approve';
        approveBtn.addEventListener('click', () => approveReview(t.id));
        actions.appendChild(approveBtn);

        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'btn-ghost btn-sm btn-danger';
        rejectBtn.textContent = 'Reject';
        rejectBtn.addEventListener('click', () => rejectReview(t.id));
        actions.appendChild(rejectBtn);

        row.appendChild(actions);
        list.appendChild(row);
      });
    }

    async function approveReview(id) {
      const { error } = await sb.from('testimonials').update({
        status: 'approved',
        visible: true,
        sort_order: testimonials.length,
      }).eq('id', id);
      if (error) { showToast('Failed to approve', true); return; }
      await loadTestimonials();
      showToast('Review approved and published!');
    }

    async function rejectReview(id) {
      const { error } = await sb.from('testimonials').update({
        status: 'rejected',
        visible: false,
      }).eq('id', id);
      if (error) { showToast('Failed to reject', true); return; }
      await loadTestimonials();
      showToast('Review rejected');
    }

    async function reorderTestimonial(fromIdx, toIdx) {
      const moved = testimonials.splice(fromIdx, 1)[0];
      testimonials.splice(toIdx, 0, moved);
      const updates = testimonials.map((t, i) => ({ id: t.id, sort_order: i }));
      for (const u of updates) {
        await sb.from('testimonials').update({ sort_order: u.sort_order }).eq('id', u.id);
      }
      renderTestimonialsList();
    }

    async function toggleTestimonial(id, visible) {
      const { error } = await sb.from('testimonials').update({ visible }).eq('id', id);
      if (error) { showToast('Failed to update', true); return; }
      await loadTestimonials();
      showToast(visible ? 'Testimonial shown' : 'Testimonial hidden');
    }

    async function deleteTestimonial(id) {
      if (!confirm('Delete this testimonial?')) return;
      const { error } = await sb.from('testimonials').delete().eq('id', id);
      if (error) { showToast('Failed to delete', true); return; }
      await loadTestimonials();
      showToast('Testimonial deleted');
    }

    document.getElementById('btn-add-testimonial')?.addEventListener('click', async () => {
      const quote = document.getElementById('testimonial-quote').value.trim();
      const authorName = document.getElementById('testimonial-author').value.trim();
      const authorTitle = document.getElementById('testimonial-title').value.trim();
      const rating = parseInt(document.getElementById('testimonial-rating').value, 10);

      if (!quote || !authorName) {
        showToast('Quote and name are required', true);
        return;
      }

      const { error } = await sb.from('testimonials').insert({
        quote,
        author_name: authorName,
        author_title: authorTitle,
        rating,
        sort_order: testimonials.length,
        visible: true,
      });

      if (error) { showToast('Failed to add: ' + error.message, true); return; }

      document.getElementById('testimonial-quote').value = '';
      document.getElementById('testimonial-author').value = '';
      document.getElementById('testimonial-title').value = '';
      document.getElementById('testimonial-rating').value = '5';
      await loadTestimonials();
      showToast('Testimonial added!');
    });

    // Lazy-load testimonials on first tab click
    document.querySelector('[data-tab="testimonials"]')?.addEventListener('click', async () => {
      if (!testimonialsLoaded) { testimonialsLoaded = true; await loadTestimonials(); }
    }, { once: true });

    // ── Download Menu (opens full public menu in print mode) ─────────────
    document.getElementById('download-menu-btn')?.addEventListener('click', () => {
      window.open('menu.html?mode=print', '_blank');
    });

    // Download report
    document.getElementById('download-report-btn')?.addEventListener('click', () => {
      window.print();
    });

    // ── Boot ──────────────────────────────────────────────────────────────────
    init();
  })();

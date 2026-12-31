/* Sinkronisasi Panel PJ ke Supabase. Muat SETELAH script utama. */
(() => {
  if (!sb) return;
  const $ = id => document.getElementById(id);
  let savedSignature = '';
  members = []; logs = [];               // buang data demo

  // Jalankan query. Gagal jika error ATAU tidak ada baris yang berubah (biasanya RLS).
  async function run(query, mustChange = true) {
    const { data, error } = await query.select();
    if (error) { showToast(`Gagal simpan: ${error.message}`, true); throw error; }
    if (mustChange && !data.length) {
      showToast('Gagal simpan: tidak ada data berubah. Cek policy RLS.', true);
      throw new Error('0 rows');
    }
    return data;
  }
  function refreshUi() {
    updateBatchLabels(); renderDashboard(); renderMemberOptions(); renderHistory();
    if (isPjUnlocked) renderIqabTable();
  }

  loadFromSupabase = async function () {
    const b = await sb.from('batches').select('*').eq('is_active', true)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (b.error) return showToast(`Gagal memuat batch: ${b.error.message}`, true);
    if (!b.data) { activeBatchId = null; members = []; logs = []; return refreshUi(); }
    const d = b.data;
    activeBatchId = d.id;
    batchConfig = { name: d.name, start: d.start_date, end: d.end_date, pjName: d.pj_name };
    savedSignature = pjSignatureDataUrl = d.pj_signature || '';
    $('pj-signature-preview').src = savedSignature;
    ['pj-signature-preview-wrap', 'pj-signature-clear']
      .forEach(id => $(id).classList.toggle('hidden', !savedSignature));

    const [m, l] = await Promise.all([
      sb.from('members').select('*').eq('batch_id', d.id).order('full_name'),
      sb.from('reading_logs').select('*').eq('batch_id', d.id)
        .eq('log_date', getTodayIsoWib()).order('created_at', { ascending: false })
    ]);
    if (m.error || l.error) return showToast(`Gagal memuat: ${(m.error || l.error).message}`, true);
    const done = new Set(l.data.map(x => x.member_id));
    members = m.data.map(x => ({
      id: x.id, name: x.full_name, track: x.group_track, iqabCount: x.iqab_count || 0,
      iqabStart: x.iqab_start_date, iqabDue: x.iqab_due_date,
      iqabProofUrl: x.iqab_proof_url, iqabProofAt: x.iqab_proof_uploaded_at,
      reportedToday: done.has(x.id)
    }));
    const names = new Map(members.map(x => [x.id, x.name]));
    logs = l.data.map(x => ({
      id: x.id, name: names.get(x.member_id) || 'Peserta', track: x.group_track,
      book: x.book_title, pages: x.pages_read,
      pageRange: x.page_from ? `${x.page_from}-${x.page_to}` : '',
      extra: [x.reading_time, x.reading_media].filter(Boolean).join(' · ')
    }));
    refreshUi();
  };

  // 1. Pengaturan batch (sebelumnya tidak punya handler sama sekali)
  $('batch-form').addEventListener('submit', async e => {
    e.preventDefault();
    const row = {
      name: $('input-batch-name').value.trim(),
      start_date: $('input-batch-start').value,
      end_date: $('input-batch-end').value,
      pj_name: $('input-pj-name').value.trim(),
      pj_signature: pjSignatureDataUrl || null,
      is_active: true
    };
    if (row.end_date < row.start_date) return showToast('Tanggal berakhir harus setelah tanggal mulai.', true);
    await run(activeBatchId
      ? sb.from('batches').update(row).eq('id', activeBatchId)
      : sb.from('batches').insert(row));
    await loadFromSupabase();
    showToast('Pengaturan batch tersimpan ke database.');
  });

  // 2. Tambah peserta (sebelumnya juga tidak punya handler)
  async function addMembers(list) {
    if (!activeBatchId) return showToast('Simpan Pengaturan Batch terlebih dahulu.', true);
    const seen = new Set(members.map(m => `${m.name.toLowerCase()}|${m.track}`));
    const rows = [];
    for (const [name, track] of list) {
      const key = `${name.toLowerCase()}|${track}`;
      if (!name || name.toLowerCase() === 'nama' || seen.has(key)) continue;
      seen.add(key);
      rows.push({ batch_id: activeBatchId, full_name: name, group_track: track });
    }
    if (!rows.length) return showToast('Tidak ada peserta baru.');
    await run(sb.from('members').insert(rows));
    await loadFromSupabase();
    showToast(`${rows.length} peserta tersimpan ke database.`);
  }
  $('add-member-form').addEventListener('submit', async e => {
    e.preventDefault();
    await addMembers([[$('new-member-name').value.trim(), $('new-member-track').value]]);
    e.target.reset();
  });
  handleCsvImport = async function (event) {
    const file = event.target.files[0];
    if (!file) return;
    const lines = (await file.text()).split(/\r?\n/).filter(x => x.trim());
    event.target.value = '';
    await addMembers(lines.map(line => {
      const [name, track = ''] = line.split(',').map(p => p.trim());
      return [name, track.toLowerCase() === 'akhwat' ? 'akhwat' : 'ikhwan'];
    }));
  };

  // 3. Iqab
  const cleared = { iqab_count: 0, iqab_start_date: null, iqab_due_date: null,
                    iqab_proof_url: null, iqab_proof_uploaded_at: null };
  async function saveMember(id, values) {
    await run(sb.from('members').update(values).eq('id', id));
    await loadFromSupabase();
  }
  incrementIqab = async function (id) {
    const m = members.find(x => String(x.id) === String(id));
    if (!m) return;
    const start = getTodayIsoWib();
    await saveMember(m.id, { iqab_count: m.iqabCount + 1, iqab_start_date: start,
                             iqab_due_date: addDaysIso(start, 3) });
  };
  resetIqab = id => saveMember(id, cleared);

  // 4. Reset data
  executeResetData = async function () {
    const type = pendingResetType;
    pendingResetType = null;
    closeModal('reset-confirm-modal');
    if (!type || !activeBatchId) return;
    const logQuery = () => sb.from('reading_logs').delete().eq('batch_id', activeBatchId);
    if (type === 'logs') await run(logQuery().eq('log_date', getTodayIsoWib()), false);
    if (type === 'iqab') await run(sb.from('members').update(cleared).eq('batch_id', activeBatchId), false);
    if (type === 'all') {
      await run(logQuery(), false);
      await run(sb.from('members').delete().eq('batch_id', activeBatchId), false);
    }
    await loadFromSupabase();
    showToast('Database berhasil diperbarui.');
  };

  // 5. Tanda tangan
  async function saveSignature(value) {
    if (!activeBatchId || value === savedSignature) return;
    await run(sb.from('batches').update({ pj_signature: value || null }).eq('id', activeBatchId));
    savedSignature = value;
  }
  $('pj-signature-preview').addEventListener('load', () => saveSignature(pjSignatureDataUrl));
  const clearLocal = clearSignature;
  clearSignature = () => { clearLocal(); return saveSignature(''); };

  // 6. PIN disimpan di database (menggantikan handler lama berbasis localStorage)
  localStorage.removeItem('c30hm_pj_pin');
  document.addEventListener('submit', async e => {
    const id = e.target.id;
    if (id !== 'pj-pin-form' && id !== 'change-pin-form') return;
    e.preventDefault();
    e.stopPropagation();
    if (id === 'pj-pin-form') {
      const { data, error } = await sb.rpc('verify_pj_pin', { p_pin: $('pj-pin-input').value.trim() });
      $('pj-pin-input').value = '';
      if (error) return showPjAuthPopup(false, 'Gagal Memeriksa PIN', error.message);
      if (!data) return showPjAuthPopup(false, 'Akses PJ Ditolak', 'PIN salah.');
      isPjUnlocked = true;
      await loadFromSupabase();
      renderSection('pj');
      return showPjAuthPopup(true, 'Akses PJ Diterima', 'Panel PJ berhasil dibuka.');
    }
    const oldPin = $('old-pin-input').value.trim(), newPin = $('new-pin-input').value.trim();
    if (newPin.length < 4 || newPin !== $('confirm-pin-input').value.trim())
      return showToast('PIN baru minimal 4 karakter dan konfirmasinya harus sama.', true);
    const { data, error } = await sb.rpc('change_pj_pin', { p_old: oldPin, p_new: newPin });
    if (error || !data) return showToast(error ? error.message : 'PIN lama salah.', true);
    e.target.reset();
    showPjAuthPopup(true, 'PIN Berhasil Diubah', 'PIN baru berlaku di semua perangkat.');
  }, true);

  window.addEventListener('focus', () => {
    if (!document.activeElement.matches('input, select')) loadFromSupabase();
  });
  loadFromSupabase();
})();

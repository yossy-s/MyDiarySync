_deduplicateAndCollectDroppedIds(entriesArray, deletedSet) {
    const bySignature = new Map(); // 'dateTime::title::fullBody' -> bestEntry
    for (const item of entriesArray) {
      if (!item || item.deleted || deletedSet.has(item.id)) continue;
      const fullBody = (item.body || '').trim();
      const fullTitle = (item.title || '').trim();
      // 日時（YYYY-MM-DDTHH:mm）＋タイトル＋本文のすべてが完全一致した場合のみ重複とみなす
      const sig = `${item.dateTime}::${fullTitle}::${fullBody}`;

      if (!bySignature.has(sig)) {
        bySignature.set(sig, item);
      } else {
        const existing = bySignature.get(sig);
        const existingScore = (existing.media?.length || 0) * 100 + (existing.tags?.length || 0) * 5 + (existing.updatedAt || 0) / 1e13;
        const currentScore = (item.media?.length || 0) * 100 + (item.tags?.length || 0) * 5 + (item.updatedAt || 0) / 1e13;
        if (currentScore > existingScore) {
          deletedSet.add(existing.id);
          bySignature.set(sig, item);
        } else {
          deletedSet.add(item.id);
        }
      }
    }
    return Array.from(bySignature.values());
  }

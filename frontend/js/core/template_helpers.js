// Pure parent-child template payload builder (zero DOM dependencies for direct unit testing)

export function buildTemplatePayload(formValues, draftChildren = []) {
  return {
    name: String(formValues?.name || '').trim(),
    group_name: String(formValues?.groupName || '').trim(),
    group_duration_days: parseInt(formValues?.groupDurationDays, 10) || 1,
    default_owner_id: Number(formValues?.defaultOwnerId) || null,
    note: String(formValues?.note || ''),
    children: (draftChildren || []).map((c) => ({
      name: String(c?.name || '').trim(),
      type_id: c?.type_id ?? null,
      owner_id: c?.owner_id ?? null,
      offset_working_days: parseInt(c?.offset_working_days, 10) || 0,
      duration_days: parseInt(c?.duration_days, 10) || 1,
      lane_index: parseInt(c?.lane_index, 10) || 0,
      is_milestone: Boolean(c?.is_milestone),
      note: String(c?.note || ''),
      reminder_enabled: c?.reminder_enabled !== undefined ? Boolean(c.reminder_enabled) : true,
      reminder_note: String(c?.reminder_note || ''),
      custom_fields: Array.isArray(c?.custom_fields) ? c.custom_fields : [],
    })),
  };
}

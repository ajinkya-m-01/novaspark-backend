// Best-effort in-app notification. Never throws and never changes the outcome of the request that
// called it: the money-moving work has already committed by the time this runs.
export async function notifyUser(supabase, { userId, title, message, type = "info", link = null }) {
  if (!userId || !title || !message) return false;
  try {
    const { error } = await supabase.from("notifications").insert({
      user_id: userId,
      title,
      message,
      type,
      link,
      link_type: link ? "internal" : null,
    });
    if (error) {
      console.warn("notification insert failed:", error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.warn("notification insert failed:", e?.message ?? e);
    return false;
  }
}

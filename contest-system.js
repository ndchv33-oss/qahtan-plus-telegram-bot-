const TELEGRAM_PUBLIC_HANDLE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
const TELEGRAM_PRIVATE_CHANNEL_ID = /^-100\d{6,16}$/;
const TELEGRAM_PUBLIC_LINK = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{4,31})\/?$/i;
const TELEGRAM_PRIVATE_INVITE = /^(?:https?:\/\/)?(?:www\.)?t\.me\/(?:\+|joinchat\/)[A-Za-z0-9_-]+\/?$/i;

export function parseContestChannelTarget(input) {
    const value = String(input ?? "").trim();
    if (!value || value.length > 300) return null;
    const [rawTarget, rawJoinLink] = value.split("|", 2).map(part => part.trim());
    if (rawTarget.startsWith("-") && TELEGRAM_PRIVATE_CHANNEL_ID.test(rawTarget)) {
        if (!rawJoinLink || !TELEGRAM_PRIVATE_INVITE.test(rawJoinLink)) return null;
        return { channelId: rawTarget, channelUrl: rawJoinLink.startsWith("http") ? rawJoinLink : `https://${rawJoinLink}` };
    }
    const publicMatch = rawTarget.match(TELEGRAM_PUBLIC_LINK);
    const handle = (publicMatch?.[1] ?? rawTarget.replace(/^@/, "")).trim();
    if (!TELEGRAM_PUBLIC_HANDLE.test(handle) || rawJoinLink) return null;
    return { channelId: `@${handle}`, channelUrl: `https://t.me/${handle}` };
}

export function isContestChannelMember(member) {
    const status = String(member?.status ?? "").toLowerCase();
    return status === "creator" || status === "administrator" || status === "member" || (status === "restricted" && member?.is_member === true);
}

export function normalizeContestName(value) {
    return String(value ?? "").normalize("NFKC").replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ؤ/g, "و").replace(/ئ/g, "ي").toLocaleLowerCase("ar").replace(/\s+/g, " ").trim();
}

export function castContestVote(contest, participantId, voterId) {
    const participant = contest?.participants?.find(item => Number(item.id) === Number(participantId));
    if (!participant) return { ok: false, reason: "participant_not_found" };
    if (Number(participant.userId) === Number(voterId)) return { ok: false, reason: "self_vote" };
    contest.voters ??= {};
    const voterKey = String(voterId);
    if (contest.rejectedVoters && Object.hasOwn(contest.rejectedVoters, voterKey)) return { ok: false, reason: "voter_rejected" };
    if (Object.hasOwn(contest.voters, voterKey)) {
        const previousParticipant = contest.participants.find(item => Number(item.id) === Number(contest.voters[voterKey]));
        const removedParticipant = contest.removedParticipants?.find(item => Number(item.id) === Number(contest.voters[voterKey]));
        return Number(contest.voters[voterKey]) === Number(participant.id)
            ? { ok: false, reason: "already_voted_for_this_participant", participant, previousParticipant }
            : { ok: false, reason: previousParticipant ? "already_voted" : "already_voted_removed_participant", participant, previousParticipant: previousParticipant ?? removedParticipant };
    }
    participant.votes = Math.max(0, Math.floor(Number(participant.votes) || 0)) + 1;
    contest.voters[voterKey] = Number(participant.id);
    return { ok: true, participant };
}

export function contestLeaderboard(contest, limit = 5) {
    const participants = Array.isArray(contest?.participants) ? contest.participants : [];
    const safeLimit = Math.max(0, Math.min(100, Math.floor(Number(limit) || 0)));
    const top = [...participants].sort((a, b) => (Number(b.votes) || 0) - (Number(a.votes) || 0) || Number(a.id) - Number(b.id)).slice(0, safeLimit);
    return { participants: top, totalParticipants: participants.length };
}

export function contestParticipantPermalink(contest, messageId) {
    if (!messageId || !contest?.channelId) return "";
    const chatId = String(contest.channelId);
    if (chatId.startsWith("@")) return `https://t.me/${chatId.slice(1)}/${encodeURIComponent(String(messageId))}`;
    const privateChannelId = chatId.match(/^-100(\d+)$/)?.[1];
    return privateChannelId ? `https://t.me/c/${privateChannelId}/${encodeURIComponent(String(messageId))}` : "";
}

export function contestVoteButtonText(votes, name = "") {
    const shortName = String(name).trim().slice(0, 20);
    return `${shortName ? `👍 تصويت لـ ${shortName}` : "👍 تصويت"} (${Math.max(0, Math.floor(Number(votes) || 0))})`;
}

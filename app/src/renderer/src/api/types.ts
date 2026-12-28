/** Wire types for the Nocturne server API (v1). See docs/API.md. */
import type { ClipLine } from '../lib/lyricClip'

export interface Image {
  url: string
  width?: number
  height?: number
}

export interface ArtistRef {
  id: string
  name: string
}

export interface AlbumRef {
  id: string
  title: string
}

export interface Track {
  id: string
  title: string
  artists: ArtistRef[]
  album: AlbumRef | null
  /** Seconds. */
  duration: number
  artwork: Image[]
  explicit?: boolean
  trackNumber?: number
  discNumber?: number
  year?: number
  /** English genre names (capabilities.catalog). */
  genres?: string[]
  liked?: boolean
  /** How it sounds, once the server has listened to it (capabilities.sound). */
  sound?: TrackSound
  /** 'youtube' = streamed from YouTube (id `yt:<videoId>`), not a library track. */
  source?: 'youtube'
  /** Streamed items: signed audio URL (also resolvable through GET /v1/tracks/{id}/stream). */
  streamUrl?: string
  /** Streamed items: official upload (Topic / VEVO / official audio). */
  isOfficial?: boolean
  /** Streamed items: id of the same song in the library, when there is one. */
  inLibrary?: string | null
  /** Uploaded by somebody and not public: only its owner has it (and administrators, while it is pending). */
  upload?: 'private' | 'pending'
}

/** Times in milliseconds. */
export interface TrackSound {
  /** Decibels that bring it to the common volume. */
  gain: number
  /** Where sound starts and ends, and where its ending begins. */
  start: number
  end: number
  outro: number
  /** Only when they are certain. */
  bpm?: number
  beatIn?: number
  beatOut?: number
  /** Camelot, e.g. "8A". */
  key?: string
  /** 0..100 by its place in this library: 100 is the liveliest song of it. */
  energy?: number
}

export interface Album {
  id: string
  title: string
  artists: ArtistRef[]
  year?: number
  artwork: Image[]
  /** Songs of the album on the server. */
  trackCount?: number
  /** Songs the record has, which may be more than the server holds (capabilities.catalog). */
  totalTracks?: number
  genres?: string[]
  type?: 'album' | 'single' | 'ep' | 'compilation'
}

/** Order of all the songs: by name, newest first, what I play most, or the liveliest (capabilities.songSort). */
export type SongSort = 'title' | 'added' | 'plays' | 'energy'

/** Where a song came from (capabilities.songScope). */
export type SongSource = 'youtube' | 'spotify' | 'upload' | 'scan' | 'download'

/** Whose library a song is in, for the account that asks (capabilities.songScope). */
export interface SongScope {
  inLibrary: boolean
  /** In the library of every account, or only in those of whoever added it. */
  scope: 'everyone' | 'private'
  /** I added it. */
  mine: boolean
  /** Null when it is not known, or it was somebody I am not told about. */
  addedBy: Person | null
  addedAt: string | null
  canShare: boolean
  canRemove: boolean
  /** Somebody uploaded it for themselves (capabilities.userUploads): it is changed from "Your music". */
  upload?: UploadStatus
}

export type UploadStatus = 'private' | 'pending' | 'public'

/** A song I uploaded for myself (capabilities.userUploads). */
export interface Upload {
  track: Track
  status: UploadStatus
  bytes: number
  at: string
  /** An administrator said no the last time it was asked for. */
  rejected: boolean
}

export interface MyUploads {
  /** Newest first. */
  items: Upload[]
  usedBytes: number
  limitBytes: number
  maxFileBytes: number
  /** False when the administrator has turned uploads off: what there was is still there. */
  enabled: boolean
}

/** GET /v1/admin/uploads: what is waiting for a review, the first to ask first, and what each account takes up. */
export interface UploadReviews {
  items: (Upload & { user: Person | null })[]
  usage: { user: Person | null; count: number; bytes: number }[]
  limitBytes: number
}

/** A song I added. */
export interface AddedSong {
  track: Track
  at: string
  shared: boolean
  source: SongSource | null
}

export interface LibraryPrefs {
  /** What I add goes to everybody's library. */
  shareNew: boolean
}

export type AlbumSort = 'added' | 'title' | 'artist' | 'year'

export interface LibraryGenre {
  name: string
  trackCount: number
  /** A cover of one of its songs. */
  artwork?: Image[]
}

export interface AlbumDetail extends Album {
  tracks: Track[]
  /** Seconds. */
  totalDuration?: number
}

export interface Artist {
  id: string
  name: string
  artwork: Image[]
  /** Artist photo (Deezer), CORS-enabled; null/absent when none was found. */
  image?: string | null
  followers?: number
}

export interface ArtistDetail extends Artist {
  bio?: string
  topTracks: Track[]
  albums: Album[]
  /** capabilities.catalog: songs of the artist, and records of others they play on. */
  trackCount?: number
  appearsOn?: Album[]
}

export interface Playlist {
  id: string
  name: string
  description?: string
  owner?: { id: string; name: string }
  artwork: Image[]
  trackCount?: number
  /** True when the signed-in user may change its songs. */
  editable?: boolean
  /** May rename, delete and share it. Older servers do not send it: there `editable` means this too (see `canManage`). */
  manageable?: boolean
  role?: 'owner' | 'editor' | 'viewer'
  /** How many friends of its owner fill it too; only when there are any (capabilities.playlistEditors). */
  editors?: number
  /** Everybody with an account here can find it (capabilities.openPlaylists). Sent to its owner, and as true to whoever sees one. */
  open?: boolean
  /** Only for whoever may manage it: anyone with `shareUrl` can see it (capabilities.playlistSharing). */
  public?: boolean
  shareUrl?: string
  /** Filled by rules (capabilities.smartPlaylists): only its name, description and rules can be changed. */
  smart?: boolean
  rules?: SmartRules
  /** True for a generated "Hecho para ti" mix (opens the read-only mix page; id is `daily-1`, `rediscover`, ...). */
  mix?: boolean
  /** Mixes: energy (0..100) of its first songs. */
  levels?: number[]
  /** Only for its owner: it is on their profile (capabilities.social). */
  onProfile?: boolean
  /** Only on somebody else's playlist that can be kept in this library: whether it is. */
  followed?: boolean
}

/** Someone as friends see them (capabilities.social). Never carries an e-mail. */
export interface Person {
  id: string
  name: string
  avatar: Image[]
}

export interface Friend extends Person {
  /** The song they are listening to, if they show it. */
  now?: Track
}

/** What the host of a group plays (capabilities.listenTogether). `at`: when it was true, in ms of the server's clock. */
export interface TogetherState {
  trackId: string
  /** Null for a song streamed from YouTube: it is found by its id. */
  track: Track | null
  positionMs: number
  playing: boolean
  at: number
}

export interface TogetherRoom {
  code: string
  host: Person
  people: Person[]
  state: TogetherState | null
  me: 'host' | 'guest'
  url: string
  /** The server's clock when it answered (ms). */
  now: number
}

/** A group seen from outside. */
export interface TogetherInvite {
  code: string
  host: Person
  listeners: number
}

export interface TogetherOverview {
  room: TogetherRoom | null
  invites: TogetherInvite[]
  now: number
}

/** `track` null in a report: nothing is on. `session`: this device in Connect. */
export interface TogetherReport {
  trackId: string | null
  positionMs: number
  playing: boolean
  at: number
  session?: string
}

export type TogetherEvent = { now: number } & (
  | { type: 'room'; room: TogetherRoom }
  | { type: 'state'; state: TogetherState | null }
  | { type: 'suggest'; trackId: string; track: Track | null; person: Person }
  /** `host`: they ended it. `idle`: they have been away too long. `moved`: this account is there from another device. */
  | { type: 'end'; reason: string }
)

export interface FriendsOverview {
  friends: Friend[]
  received: (Person & { at: string })[]
  /** What was typed when asking; the server does not say whether anybody has that name. */
  sent: { id: string; name: string; at: string }[]
  blocked: Person[]
  unreadSongs: number
  /** Everything not read yet, `unreadSongs` included (capabilities.chat). */
  unreadMessages?: number
}

/** The other side of a conversation. `gone`: not a friend any more, whatever the reason; no name and no photo come. */
export interface ChatPerson extends Person {
  gone?: true
}

/** `read` and what became of the song come only in my messages, and only while we are friends. */
export interface ChatMessage {
  id: string
  mine: boolean
  text: string
  at: string
  /** Missing when it carried no song; null when it did and the song is not there any more. */
  track?: Track | null
  read?: boolean
  heard?: boolean
  /** In one of their playlists. */
  kept?: boolean
  forwarded?: boolean
}

export interface Chat {
  person: ChatPerson
  last: ChatMessage
  unread: number
}

/** Oldest first. `more`: there are others before these. */
export interface ChatPage {
  person: ChatPerson
  items: ChatMessage[]
  more: boolean
}

export interface SocialSettings {
  bio: string
  showProfile: boolean
  showNow: boolean
  showTop: boolean
  showActivity: boolean
  /** Private session: nothing heard until then is shown, not even later. */
  privateUntil: string | null
}

export type ActivityItem =
  | { kind: 'like'; person: Person; at: string; track: Track }
  | { kind: 'playlist'; person: Person; at: string; playlist: Playlist }

export interface SongMessage {
  id: string
  person: Person
  track: Track
  note: string
  at: string
  read: boolean
}

export interface Profile extends Person {
  me: boolean
  bio: string
  playlists: (Playlist & { publishedAt: string })[]
  topTracks?: Track[]
  topArtists?: string[]
  now?: Track
  /** How alike two tastes are; only when both show what they play most. */
  match?: { percent: number; artists: string[] }
}

/**
 * A song as it appears in a playlist. The same song may appear more than once; servers that support
 * that give every occurrence its own `entryId` (unique within the playlist). Older servers omit it.
 */
export interface PlaylistTrack extends Track {
  entryId?: string
  /** ISO 8601: when this song was added to the playlist. */
  addedAt?: string
  /** Who added it, in a playlist that several people fill. */
  addedBy?: Person
}

/** GET /v1/playlists/{id}/editors: whose it is, and who else may change its songs. */
export interface PlaylistEditors {
  owner: Person
  editors: (Person & { addedAt?: string })[]
}

/** One of the playlists open to everybody here. */
export interface OpenPlaylist extends Playlist {
  openedAt: string
  followed?: boolean
}

export interface PlaylistDetail extends Playlist {
  /** In playlist order. May contain the same song more than once. */
  tracks: PlaylistTrack[]
}

export interface CreatePlaylistInput {
  /** 1–100 characters. */
  name: string
  /** ≤ 300 characters. */
  description?: string
  /** Songs to put in the new playlist, in order. */
  trackIds?: string[]
  /** Creates a smart playlist instead (never together with `trackIds`). */
  rules?: SmartRules
}

export interface AddToPlaylistOptions {
  /** Append songs even when they are already in the playlist (another occurrence). */
  allowDuplicates?: boolean
}

export interface UpdatePlaylistInput {
  name?: string
  description?: string
  /** Smart playlists only. */
  rules?: SmartRules
}

export type SmartRule =
  | { field: 'genre' | 'artist'; op: 'is' | 'isNot'; value: string[] }
  | { field: 'title' | 'album'; op: 'contains' | 'notContains'; value: string }
  /** Both ends included, at least one set. Durations are in seconds. */
  | { field: 'year' | 'duration' | 'plays'; op: 'between'; value: [number | null, number | null] }
  /** Days, 1 to 3650. */
  | { field: 'added' | 'lastPlayed'; op: 'inLast' | 'notInLast'; value: number }
  | { field: 'liked' | 'explicit'; op: 'is'; value: boolean }
  | { field: 'lyrics'; op: 'is'; value: 'synced' | 'any' | 'none' }

export type SmartSort = 'random' | 'added' | 'title' | 'artist' | 'year' | 'plays' | 'lastPlayed'

export interface SmartRules {
  match: 'all' | 'any'
  rules: SmartRule[]
  sort: SmartSort
  order: 'asc' | 'desc'
  limit: number | null
}

/** Response of POST /v1/smart-playlists/preview. */
export interface SmartPreview {
  /** Songs that meet the rules. */
  matching: number
  /** Songs left after the limit. */
  total: number
  items: Track[]
}

/**
 * Response of POST /v1/playlists/:id/tracks. Unless `allowDuplicates` was sent, songs already in the
 * playlist are skipped (listed in `skipped`), not duplicated.
 */
export interface AddToPlaylistResult {
  added: number
  skipped: string[]
  playlist: Playlist
}

/** Limits enforced by the server (and mirrored by the forms). */
export const PLAYLIST_NAME_MAX = 100
export const PLAYLIST_DESCRIPTION_MAX = 300

export type UserRole = 'admin' | 'user'

export interface User {
  id: string
  username: string
  displayName: string
  avatar?: Image[]
  /** Admins can open the Admin section. Missing = 'user'. */
  role?: UserRole
  /** Admin-set temporary password: the user must choose their own before using the app. */
  mustChangePassword?: boolean
  /** Optional account e-mail (welcome / password-reset messages). */
  email?: string | null
  /** Signed up by themselves and not trusted yet: listens and keeps playlists, but changes nothing shared. */
  limited?: boolean
  /** Effective permission to stream from YouTube (feature enabled and allowed for this user). */
  canStreamYoutube?: boolean
}

export interface Session {
  accessToken: string
  refreshToken: string
  /** Seconds until access token expiry. */
  expiresIn: number
  user: User
}

export type RegistrationMode = 'closed' | 'approval' | 'open'

/** POST /v1/auth/register. */
export interface RegisterInput {
  username: string
  password: string
  displayName?: string
  email?: string
  language?: string
  /** Left empty by people: the field is hidden. */
  website?: string
}

export interface ServerInfo {
  name: string
  version: string
  apiVersion: 1
  /** Who may create an account: nobody (default), anyone after the admin approves, or anyone at once. */
  registration?: RegistrationMode
  capabilities?: {
    lyrics?: boolean
    /** Server implements the OpenSubsonic API and /v1/me/app-passwords. */
    openSubsonic?: boolean
    /** Server implements the user lyrics editor (POST /v1/lyrics/search, PUT/DELETE /v1/tracks/{id}/lyrics). */
    lyricsEditor?: boolean
    /** Users can report wrong lyrics (POST /v1/tracks/{id}/lyrics/report) and admins triage them. */
    lyricsReports?: boolean
    /** GET /v1/search/lyrics: search inside the lyrics text. */
    lyricsSearchByText?: boolean
    /** GET /v1/tracks/{id}/lyrics/translation. */
    lyricsTranslation?: boolean
    /** GET /v1/lyrics/translation/languages and any `to` language on the translation route. */
    lyricsTranslationTargets?: boolean
    /** POST /v1/tracks/{id}/lyrics/publish-lrclib. */
    lyricsPublish?: boolean
    /** POST/GET /v1/tracks/{id}/stems: vocals / drums / bass / other + instrumental separation. */
    stems?: boolean
    /** GET /v1/tracks/{id}/download: save the whole song (MP3 or original file) to the device. */
    trackDownload?: boolean
    /** POST /v1/tracks/{id}/snippets: a few seconds of a song as MP3, or under a video drawn by the app. */
    trackSnippets?: boolean
    /** It draws the lyric videos itself, much faster than a phone. */
    clipRender?: boolean
    /** POST /v1/library/tracks/lookup: fresh data for songs the app already holds. */
    trackLookup?: boolean
    /** Friends, profiles and songs sent between them. */
    social?: boolean
    /** Friends write to each other (/v1/friends/chats, /v1/friends/{id}/messages). */
    chat?: boolean
    /** Messages of friends reach a closed app (Web Push, /v1/push/*). */
    push?: boolean
    songSort?: boolean
    /** Each account has its own library: whose a song is in, sharing it with everybody, and the log of who adds each one. */
    songScope?: boolean
    /** Each account uploads music of its own, private until an administrator lets everybody have it. */
    userUploads?: boolean
    /** POST /v1/feedback, and a mailbox where the same crash is told once and can be marked as done. */
    feedback?: boolean
    /** Several people hear at once what one of them plays. */
    listenTogether?: boolean
    /** The server separates on a GPU (fast); false = CPU fallback (slow). */
    stemsGpu?: boolean
    /** Server has the faster vocals + instrumental separation (`?mode=karaoke`). */
    stemsKaraoke?: boolean
    /** Admin lyrics version history (list + revert). */
    lyricsHistory?: boolean
    likes?: boolean
    /** Library list routes accept `limit` up to 5000. */
    libraryBulk?: boolean
    /** Albums sorted and filtered, genres, and every song of an artist. */
    catalog?: boolean
    scrobble?: boolean
    /** Server implements /v1/admin/*. */
    admin?: boolean
    /** /v1/admin/cleanup/* (metadata, duplicates and covers) and PATCH /v1/admin/tracks/{id}. */
    cleanup?: boolean
    /** Download sources the server can fetch music from. */
    sources?: AdminSource[]
    /** Server accepts audio uploads; value is the max size in bytes. */
    uploadMaxBytes?: number
    /** Server implements /v1/connect/* (remote playback control between devices). */
    connect?: boolean
    /** Server lets users create and edit their own playlists (POST/PATCH/DELETE /v1/playlists…). */
    playlists?: boolean
    /** Playlists filled by rules, and POST /v1/smart-playlists/preview. */
    smartPlaylists?: boolean
    /** Server implements /v1/spotify/* (connect a Spotify account and import its playlists). */
    spotifyImport?: boolean
    /** Server implements GET /v1/radio (Autoplay: similar songs from the library). */
    radio?: boolean
    /** Server implements /v1/listenbrainz/* (scrobbling to ListenBrainz). */
    listenbrainz?: boolean
    /** An Instagram Stories App ID is configured (see `integrations.instagramStories`). */
    instagramStories?: boolean
    /** Optional YouTube streaming is enabled by the admin (see GET /v1/youtube/search). */
    youtubeStreaming?: boolean
    /** Server implements GET /v1/tracks/{id}/video (watch the clip of a YouTube item while it plays). */
    youtubeVideo?: boolean
    /** Server implements PUT /v1/playlists/{id}/share and GET /v1/shared/{token} (public playlists). */
    playlistSharing?: boolean
    /** Playlists open to every account of the server (GET /v1/playlists/open). */
    openPlaylists?: boolean
    /** Friends may be let in to change the songs of a playlist (/v1/playlists/{id}/editors). */
    playlistEditors?: boolean
    /** Public Spotify playlists can be imported by link, without connecting an account (GET /v1/spotify/public). */
    spotifyLinks?: boolean
    /** Server implements GET /v1/tracks/{id}/pulse (beat and bass map for the animations). */
    trackPulse?: boolean
    /** Songs carry `sound`. */
    sound?: boolean
    /** Server implements GET /v1/tracks/{id}/clip (music videos of library songs). */
    trackClips?: boolean
    /** Server implements GET /v1/tracks/{id}/offline-manifest and POST /v1/offline/manifest. */
    offline?: boolean
    /** Server implements GET /v1/tracks/{id}/share-link (universal public link for sharing a song). */
    shareLink?: boolean
    /** Server can transcode downloads to a smaller format (otherwise downloads are the original files). */
    transcode?: boolean
  }
  /** Present only when the server operator configured them. */
  integrations?: {
    /** Public Facebook App ID (NOCTURNE_FACEBOOK_APP_ID): enables "share to Instagram story" in the mobile apps. */
    instagramStories?: { appId: string }
  }
}

/** GET /v1/tracks/{id}/share-link: a public link to the song (never audio / server links). */
export interface ShareLink {
  found: boolean
  /** Best link to share: the song.link page when available, else the Spotify URL. */
  url?: string
  pageUrl?: string | null
  spotifyUrl?: string
  /** Per platform: spotify, appleMusic, youtubeMusic, youtube, deezer, tidal, amazonMusic. */
  links?: Record<string, string>
}

/** GET /v1/listenbrainz/status */
export interface ListenBrainzStatus {
  connected: boolean
  /** Scrobbling on/off (the token stays saved when off). */
  enabled: boolean
  /** Also send "now playing". */
  nowPlaying: boolean
  userName: string | null
  /** Listens waiting to be sent (retrying). */
  pending: number
  lastError: string | null
  lastOkAt?: string | null
}

// ---- Spotify import (capabilities.spotifyImport) ------------------------

export interface SpotifyAccount {
  id: string
  displayName: string
}

/** GET /v1/spotify/status */
export interface SpotifyStatus {
  /** False when the server has no Spotify app credentials: importing is unavailable. */
  configured: boolean
  connected: boolean
  account?: SpotifyAccount
  /** ISO 8601: when the stored Spotify authorization stops working (~180 days after connecting). */
  expiresAt?: string
  /** ISO 8601: Spotify asked for a pause and nothing can be imported until then. */
  blockedUntil?: string | null
}

/** One of the user's playlists on Spotify (GET /v1/spotify/playlists). */
export interface SpotifyPlaylist {
  id: string
  name: string
  trackCount: number
  /** Cover image URL. */
  image?: string
  /** Owner: the server sends `{ id, name }`; older servers sent the display name. */
  owner?: string | { id?: string; name?: string } | null
  public?: boolean
}

/** Display name of a Spotify playlist owner, whatever shape the server sent. */
export function spotifyOwnerName(owner: SpotifyPlaylist['owner']): string {
  if (!owner) return ''
  if (typeof owner === 'string') return owner
  return owner.name || owner.id || ''
}

export type SpotifyImportStatus = 'queued' | 'reading' | 'matching' | 'downloading' | 'done' | 'failed' | 'cancelled'

export interface SpotifyImportFailure {
  title: string
  artists: string
  reason: string
}

export interface SpotifyImport {
  id: string
  status: SpotifyImportStatus
  spotifyPlaylist: { id: string; name: string; image?: string }
  /** The Nocturne playlist being filled, once it exists. */
  playlistId?: string
  total: number
  /** Songs that were already in the library. */
  matched: number
  /** Songs downloaded to the server during the import. */
  downloaded: number
  /** Songs that could not be found / downloaded. */
  failed: number
  /** Songs not processed yet. */
  pending: number
  failures: SpotifyImportFailure[]
  /** Optional human readable reason when `status` is 'failed' (not in the base contract). */
  error?: string
  createdAt: string
  finishedAt?: string
}

/** POST /v1/spotify/imports */
export interface StartSpotifyImportInput {
  /** Spotify playlist id or open.spotify.com URL. */
  playlist: string
  /** Download songs missing from the library (server default: true). */
  download?: boolean
}

// ---- Connect (remote playback control) --------------------------------

/** Playback snapshot a session reports and controllers read. */
export interface ConnectPlaybackState {
  status?: 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error'
  track?: Track | null
  position?: number
  duration?: number
  shuffle?: boolean
  repeat?: 'off' | 'all' | 'one'
  /** 0..1 */
  volume?: number
  muted?: boolean
  queueLength?: number
  /** What the queue was started from (album, playlist…), when known. */
  context?: ConnectContext | null
  /** "Next from <context>": ids of the next few context tracks (≤ CONNECT_UP_NEXT). */
  upNext?: string[]
  /** "Next in queue": ids of the user-queued tracks, in play order (≤ CONNECT_UP_NEXT). */
  userQueue?: string[]
  /** Sender clock (ms since epoch) when this snapshot was taken. Informational only. */
  updatedAt?: number
}

export interface ConnectContext {
  type: 'album' | 'playlist' | 'artist' | 'search' | 'library' | 'home' | 'tracks'
  id?: string
  name?: string
}

/** Most track ids a playContext / addToQueue / playNext command may carry (server-enforced). */
export const CONNECT_MAX_TRACK_IDS = 5000
/** Upcoming ids included in a reported state. */
export const CONNECT_UP_NEXT = 50

/** Payload of the `playContext` command: the receiving player loads these tracks and starts at `startIndex`. */
export interface ConnectPlayContextPayload {
  context: ConnectContext
  trackIds: string[]
  startIndex: number
  shuffle?: boolean
}

/** Payload of `addToQueue` / `playNext`. */
export interface ConnectTrackIdsPayload {
  trackIds: string[]
}

export interface ConnectSession {
  id: string
  name: string
  platform: string
  controllable: boolean
  state: ConnectPlaybackState
  online: boolean
  lastSeenAt: string
}

export interface ConnectSessionList {
  sessions: ConnectSession[]
}

export type ConnectCommandKind =
  | 'play' | 'pause' | 'toggle' | 'next' | 'previous'
  | 'seek' | 'setShuffle' | 'setRepeat' | 'setVolume' | 'stop' | 'transferTo'
  | 'playContext' | 'addToQueue' | 'playNext'

export interface ConnectCommand {
  kind: ConnectCommandKind
  payload?: Record<string, unknown>
}

/** Events pushed down the SSE stream. */
export type ConnectEvent =
  | { type: 'command'; kind: ConnectCommandKind; payload: Record<string, unknown> }
  /** `sessionId` names the session whose state changed (absent on older servers: then it is our own). */
  | { type: 'state'; sessionId?: string; state: ConnectPlaybackState }
  | { type: 'closed' }
  /** Something changed among friends: `what` is asked, accepted, song... With `message`, who wrote it. */
  | { type: 'social'; what?: string; from?: string; name?: string }

export interface Page<T> {
  items: T[]
  offset: number
  limit: number
  total: number
}

export type HomeSection =
  | { id: string; title: string; kind: 'tracks'; items: Track[] }
  | { id: string; title: string; kind: 'albums'; items: Album[] }
  | { id: string; title: string; kind: 'artists'; items: Artist[] }
  | { id: string; title: string; kind: 'playlists'; items: Playlist[] }

export interface Home {
  sections: HomeSection[]
}

export type SearchType = 'track' | 'album' | 'artist' | 'playlist'

export interface SearchResults {
  tracks: Track[]
  albums: Album[]
  artists: Artist[]
  playlists: Playlist[]
  /** The best match of all; missing on older servers, null when nothing matches. */
  top?: { kind: SearchType; id: string } | null
  /** Present when the server searches inside lyrics too (capability lyricsSearchByText). */
  lyrics?: LyricsTextHit[]
}

/** One hit of GET /v1/search/lyrics. `snippet` marks the matched words with «…»; `lineStart` is in seconds. */
export interface LyricsTextHit {
  track: Track
  snippet: string
  lineStart?: number | null
}

export type LyricsReportReason = 'wrong_song' | 'out_of_sync' | 'incomplete' | 'other'

export interface LyricsReport {
  id: string
  track: { id: string; title: string; artist: string; artwork?: Image[] }
  user: { id: string; name: string }
  reason: LyricsReportReason
  comment: string
  createdAt: string
  status: 'open' | 'resolved' | 'dismissed'
}

/** GET /v1/tracks/{id}/lyrics/translation; `start` in seconds (null for plain lyrics). */
export interface LyricsTranslation {
  /** 'genius' for human translations, anything else is treated as machine translation. */
  source: string
  lang: string
  /** Engine that produced it: 'genius' | 'nllb' | 'argos'. */
  engine?: string
  /** ISO code of the original lyrics' language, when the server could tell. */
  detected?: string | null
  lines: Array<{ text: string; start?: number | null }>
}

/** GET /v1/lyrics/translation/languages */
export interface LyricsTranslationLanguages {
  languages: Array<{ code: string; name: string }>
  /** The server translates on a GPU. */
  gpu: boolean
}

/** GET /v1/admin/lyrics/retry-status */
export interface LyricsRetryStatus {
  lastRun: { startedAt: string; finishedAt: string | null; checked: number; found: number } | null
  nextRunAt: string | null
}

/** One stored version of a track's lyrics (admin history). */
export interface LyricsVersion {
  id: string
  at: string
  by: string | null
  source: string | null
  format: LyricsFormat
  lines: number
}

/** One video-only (no audio) H.264 MP4 rendition of a YouTube clip, proxied and signed by the server. */
export interface VideoRendition {
  height: number
  fps: number
  bitrateKbps: number
  /** Pre-signed URL (no auth headers needed); supports Range requests. */
  url: string
}

/** GET /v1/tracks/{id}/video: the renditions of a track's YouTube clip, lowest first. */
export interface TrackVideo {
  videoId: string
  renditions: VideoRendition[]
  /** ISO 8601 timestamp after which the URLs stop working. */
  expiresAt: string
  /** Library songs: where the clip is while the song plays, [[song second, clip minus song seconds], ...]. */
  sync?: [number, number][]
}

/** GET /v1/tracks/{id}/clip: the official video of a library song, or "still looking" (ask again later). */
export type TrackClip = { videoId: string; sync: [number, number][] } | { status: 'searching' }

/** GET /v1/tracks/{id}/pulse: beat times (ms) and bass level (base64 uint8 at `hz`) for the animations. */
export interface TrackPulse {
  bpm: number | null
  beats: number[]
  hz: number
  bass: string
  /** Outline of the whole song (base64, one byte per slice). */
  wave?: string
}

export interface StreamInfo {
  /** Short-lived, pre-signed URL the audio element can load without auth headers. */
  url: string
  /** ISO 8601 timestamp after which the URL stops working. */
  expiresAt: string
  mimeType?: string
  bitrate?: number
  sound?: TrackSound
}

/** GET /v1/tracks/{id}/offline-manifest: everything needed to store one track for offline use, in one call. */
export interface OfflineManifest {
  trackId: string
  track: Track
  stream: StreamInfo
  /** File size in bytes, when the server knows it. */
  sizeBytes: number | null
  /** Signed cover (512 px) URL, or null when the track has no cover. */
  art: { url: string; size: number } | null
  lyrics: ServerLyrics | null
}

export interface ServerLyrics {
  /** LRC text with [mm:ss.xx] timestamps, or null if only plain lyrics exist. */
  synced: string | null
  plain: string | null
  /**
   * TTML document (W3C Timed Text / Apple Music style, may contain word-level
   * <span begin end> timing) uploaded for this track by an admin. Takes priority
   * over every other source when present. Optional for older servers.
   */
  ttml?: string | null
  /** Shared per-track timing offset in ms (positive = lyrics later). Optional for older servers. */
  offsetMs?: number
  /** "admin" / "user" when synced / plain come from stored lyrics (top priority, beats LRCLIB). */
  source?: string
  /** Where stored user lyrics came from (lrclib / genius / lyricsmania / file / manual). */
  origin?: string
  /** Id of the account that saved the stored lyrics. */
  editedBy?: string | null
}

export type LyricsSearchSource = 'lrclib' | 'genius' | 'lyricsmania'

/** One result of POST /v1/lyrics/search; `start` (seconds) is null for plain lyrics. */
export interface LyricsSearchResult {
  source: LyricsSearchSource
  title: string
  artist: string
  lines: Array<{ text: string; start: number | null }>
}

export interface SaveUserLyricsInput {
  format: 'lrc' | 'plain'
  content: string
  /** Where the text came from (informational): lrclib / genius / lyricsmania / file / manual. */
  source?: string
}

export type LyricsFormat = 'ttml' | 'lrc' | 'plain'

// ---- Admin (/v1/admin/*, role 'admin' only) -------------------------------

export type AdminSource = 'spotify' | 'youtube'

/** How far the server is with listening to the library. */
export interface SoundStatus {
  enabled: boolean
  tracks: number
  heard: number
  failed: number
  pending: number
  running: boolean
}

export interface AdminStats {
  tracks: number
  albums: number
  artists: number
  playlists: number
  users: number
  /** Total size of the music library on disk. */
  storageBytes: number
  /** Free space left on the music volume, if known. */
  freeBytes?: number
  plays: number
  /** Jobs currently queued or running. */
  activeJobs: number
}

export interface SourceResult {
  /** Opaque id understood by POST /v1/admin/downloads for this source. */
  id: string
  source: AdminSource
  kind: 'track' | 'album' | 'playlist'
  title: string
  artist: string
  album?: string
  duration?: number
  artworkUrl?: string
  /** Public page for the item (shown as a link). */
  url?: string
  /** True when the library already contains this item. */
  inLibrary?: boolean
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export type JobKind = 'download' | 'import' | 'rescan' | 'backup' | 'restore' | 'cleanup' | 'stems' | 'youtube_save'

export interface AdminJob {
  id: string
  kind: JobKind
  source?: AdminSource | 'url'
  title: string
  status: JobStatus
  /** 0..1 when known. */
  progress?: number
  /** Human readable step, e.g. "Downloading 3/12". */
  message?: string
  error?: string
  /** Tracks added by the job so far. */
  trackIds?: string[]
  createdAt: string
  finishedAt?: string
}

export interface AdminUser extends User {
  role: UserRole
  /** Per-user YouTube streaming permission (admins always can). */
  canStreamYoutube?: boolean
  createdAt: string
  lastLoginAt?: string | null
  disabled?: boolean
  language?: 'es' | 'en' | null
  avatar?: Image[]
  /** False: limited account (see User.limited). Missing on older servers = trusted. */
  trusted?: boolean
  /** Signed up and waiting for an admin. */
  pending?: boolean
  selfRegistered?: boolean
}

/** One YouTube search result (GET /v1/youtube/search). */
export interface YoutubeResult {
  /** The video id (the track id is `yt:<id>`). */
  id: string
  title: string
  artist: string
  durationMs: number
  thumbnail: string
  /** Square-cropped covers served by the server. */
  artwork?: Image[]
  /** Topic / VEVO / official audio. */
  isOfficial: boolean
  /** Library track id when the song is already in the library. */
  inLibrary: string | null
}

export interface YoutubeSaveJob {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  progress?: number | null
  error?: string | null
  trackIds: string[]
}

export interface YoutubeSaveResponse {
  job: YoutubeSaveJob
  inLibrary: string | null
}

export interface AdminSettings {
  youtubeStreaming: boolean
  registration?: RegistrationMode
}

/** Outcome of an account e-mail the server tried to send (failures never fail the request). */
export interface MailResult {
  sent: boolean
  /** Machine code when `sent` is false: not_configured, no_email, daily_limit, auth_failed... */
  error?: string
}

/** Create/update responses carry the e-mail outcome when one was requested. */
export type AdminUserResult = AdminUser & { welcomeEmail?: MailResult; passwordEmail?: MailResult; approvalEmail?: MailResult }

export interface CreateUserInput {
  username: string
  displayName?: string
  password: string
  role: UserRole
  /** Force a password change at first sign-in (server default: true). */
  mustChangePassword?: boolean
  email?: string
  /** Language of e-mails sent to this account. */
  language?: 'es' | 'en'
  /** Server default: true when an e-mail is present and SMTP is configured. */
  sendWelcomeEmail?: boolean
}

export interface UpdateUserInput {
  displayName?: string
  password?: string
  role?: UserRole
  disabled?: boolean
  /** Only meaningful together with `password` (server default: true). */
  mustChangePassword?: boolean
  /** "" or null clears it. */
  email?: string | null
  /** Only with `password`: e-mail the new temporary password. */
  sendEmail?: boolean
  /** Per-user permission to stream from YouTube. */
  canStreamYoutube?: boolean
  trusted?: boolean
  /** Lets a pending sign-up in. */
  approve?: boolean
}

export interface DiagnosticReport {
  id: string
  userId: string
  username: string | null
  createdAt: string
  occurredAt: string | null
  source: 'crash' | 'manual'
  /** idea | bug: what somebody wrote; js | native | server: what was noticed; log: a log somebody sent. */
  kind: string
  version: string
  os: string
  device: string
  body: string
  /** From here on, only from servers with capabilities.feedback. */
  message?: string
  count?: number
  lastAt?: string
  done?: boolean
}

/** What somebody tells the administrators (capabilities.feedback). */
export interface Feedback {
  type: 'idea' | 'bug'
  message: string
  version: string
  os: string
  device: string
  log?: string
}

export interface Backup {
  id: string
  createdAt: string
  sizeBytes: number
  /** What the backup contains, e.g. "database", "database+playlists". */
  label?: string
  /** The fields below come from servers that back up both databases. */
  kind?: BackupKind
  /** Songs and accounts it held; null when unknown. */
  tracks?: number | null
  accounts?: number | null
  parts?: BackupPart[]
}

export type BackupKind = 'manual' | 'auto' | 'before-restore' | 'legacy'

/** `library`: songs and playlists. `nocturne`: accounts, likes and listening history. */
export type BackupPart = 'library' | 'nocturne'

export interface HiddenTrack extends AdminTrack {
  hiddenAt: string
}

export interface AdminTrack extends Track {
  addedAt?: string
  playCount?: number
  /** Size of the audio file in bytes. */
  sizeBytes?: number
  format?: string
  /** Lyrics stored on the server for this track, if any. */
  lyrics?: LyricsFormat | null
  /** What the player would serve for this track, from ANY source (newer servers). */
  lyricsStatus?: 'synced' | 'plain' | 'instrumental' | 'none'
  /** Where those lyrics come from: stored (admin / user) | lrcFile | auto (LRCLIB, Genius...) | novaLrc. */
  lyricsSource?: 'stored' | 'lrcFile' | 'auto' | 'novaLrc' | null
}

export type SongLogAction = 'added' | 'joined' | 'shared' | 'unshared' | 'removed'

/** One line of GET /v1/admin/song-log (capabilities.songScope). Title and artist are as they were then. */
export interface SongLogEntry {
  id: number
  at: string
  action: SongLogAction
  source: SongSource | null
  trackId: string
  title: string
  artist: string
  artwork: Image[]
  /** False: the song is no longer on the server. */
  exists: boolean
  /** As it is now. */
  scope: 'everyone' | 'private' | null
  /** Null: the account was deleted. */
  user: Person | null
}

/** PATCH /v1/admin/tracks/{id}: `changeId` is the clean-up change that undoes the edit; null when nothing changed. */
export interface EditedTrack extends AdminTrack {
  changeId: string | null
}

// ---- Library clean-up (capabilities.cleanup) --------------------------------

export type CleanupSource = 'spotify' | 'deezer' | 'itunes' | 'local' | 'isrc' | 'title'

export interface TrackFields {
  title: string
  /** Several artists are separated by ", ". */
  artist: string
  album: string
}

export interface CleanupFields extends TrackFields {
  coverUrl?: string
}

export interface DuplicateTrack extends AdminTrack {
  likes: number
  playlists: number
}

interface ProposalBase {
  id: string
  /** 0..1 */
  confidence: number
  source: CleanupSource
}

export interface DataProposal extends ProposalBase {
  kind: 'data'
  track: AdminTrack
  before: CleanupFields
  after: CleanupFields
}

export interface CoverProposal extends ProposalBase {
  kind: 'cover'
  track: AdminTrack
  after: { coverUrl: string }
}

export interface DuplicateProposal extends ProposalBase {
  kind: 'duplicate'
  tracks: DuplicateTrack[]
  /** Id of the song proposed to stay. */
  keep: string
}

export type CleanupProposal = DataProposal | CoverProposal | DuplicateProposal

export interface CleanupScan {
  running: boolean
  done: number
  total: number
  finishedAt: string | null
}

export interface Cleanup {
  scan: CleanupScan
  /** Surest first. */
  items: CleanupProposal[]
}

export interface CleanupApplyItem {
  id: string
  /** Corrects the proposed data. */
  after?: TrackFields
  /** Corrects which duplicate stays. */
  keep?: string
}

export interface CleanupFailure {
  id: string
  message: string
}

export interface CleanupApplyResult {
  batchId: string
  applied: string[]
  stale: string[]
  failed: CleanupFailure[]
}

export interface CleanupChange {
  id: string
  batchId: string
  kind: string
  before?: Partial<CleanupFields> | null
  after?: Partial<CleanupFields> | null
  tracks?: AdminTrack[]
  at: string
  by?: string | null
  state: 'applying' | 'applied' | 'undone'
}

export interface CleanupUndoResult {
  undone: string[]
  failed: CleanupFailure[]
}

/** GET /v1/admin/lyrics/coverage */
export interface LyricsCoverage {
  total: number
  synced: number
  plain: number
  instrumental: number
  none: number
  withLyrics: number
  bySource: { stored: number; lrcFile: number; auto: number; novaLrc: number }
}

export interface SetLyricsInput {
  format: LyricsFormat
  /** TTML document (≤ 1 MiB), LRC text with timestamps or plain text (≤ 200 KB), UTF-8. */
  content: string
}

// ---- Listening stats (GET /v1/stats/*) ------------------------------------

export type StatsRange = 'week' | 'month' | 'year' | 'all'

export interface StatsTotals {
  minutes: number
  plays: number
  distinctTracks: number
  distinctArtists: number
}

export interface StatsDelta {
  minutes: number
  /** Percent change in minutes; null when the previous period had none. */
  minutesPct: number | null
  plays: number
}

export interface StatsTopTrack {
  track: Track
  plays: number
  minutes: number
}

export interface StatsTopArtist {
  artist: Artist
  plays: number
  minutes: number
}

export interface StatsTopAlbum {
  album: Album
  plays: number
  minutes: number
}

export interface StatsSummary {
  range: StatsRange
  offset: number
  /** First local date (YYYY-MM-DD); null for "all". */
  start: string | null
  /** Exclusive end date; null for "all". */
  end: string | null
  label: string
  totals: StatsTotals
  previous: StatsTotals | null
  delta: StatsDelta | null
  topTracks: StatsTopTrack[]
  topArtists: StatsTopArtist[]
  topAlbums: StatsTopAlbum[]
}

export interface StatsHistoryItem {
  /** Local date (YYYY-MM-DD) the bucket starts on. */
  start: string
  minutes: number
  plays: number
}

export interface StatsHistory {
  period: 'week' | 'month'
  items: StatsHistoryItem[]
}

/** Per-user equalizer (GET/PUT /v1/me/eq). `updatedAt` is null until the user saved something. */
export interface EqStateWire {
  enabled: boolean
  preamp: number
  gains: number[]
  presetId: string | null
  updatedAt: string | null
}

/** A user's custom equalizer preset (/v1/me/eq/presets). */
export interface EqPresetWire {
  id: string
  name: string
  preamp: number
  gains: number[]
  createdAt: string
  updatedAt: string
}

export interface EqPresetInput {
  name: string
  preamp: number
  gains: number[]
}

// ---- Stem separation (capabilities.stems) --------------------------------

export type StemName = 'vocals' | 'drums' | 'bass' | 'other' | 'instrumental'
export type StemFormat = 'flac' | 'wav' | 'mp3'
export type StemsStatus = 'none' | 'queued' | 'running' | 'ready' | 'failed'

export interface StemFile {
  name: StemName
  /** Signed URL (Range + CORS). `?format=wav|mp3` / `&dl=1` can be appended. */
  url: string
  size: number
  format: StemFormat
}

export interface StemsInfo {
  status: StemsStatus
  /** 0..100 */
  progress: number
  model: string
  stems: StemFile[]
  createdAt: string | null
  jobId?: string | null
  error?: string | null
  /** Signed ZIP URL; append `&format=flac|wav|mp3`. */
  zipUrl?: string
  /** Signed URL of one Opus file with the four stems as 8 channels (full separations only). */
  mixUrl?: string
  formats?: StemFormat[]
  /** BPM / musical key found while separating. */
  dj?: { bpm: number | null; key: string | null; camelot: string | null } | null
  /** Separations the user may still start today (null = unlimited). */
  remaining?: number | null
}

/** GET /v1/tracks/{id}/download: a signed link to the whole song as an attachment. */
export interface SnippetRequest {
  format: 'mp3' | 'mp4'
  /** Seconds. */
  start: number
  seconds: number
  fps?: number
  codec?: 'h264' | 'vp8'
}

export interface ClipRequest {
  /** Seconds. */
  start: number
  seconds: number
  title: string
  artist: string
  lines: ClipLine[]
}

export interface TrackSnippet {
  /** Signed link to the file, served as an attachment. Works for an hour. */
  url: string
  filename: string
  mimeType: string
  sizeBytes: number
}

export interface TrackDownloadInfo {
  url: string
  filename: string
  format: string
  mimeType: string
  /** True when the server converts the file to MP3 first (a few seconds). */
  converted: boolean
}

// ---- App passwords for Subsonic apps (capabilities.openSubsonic) ---------

export interface AppPassword {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
  lastUsedBy: string | null
}

export interface AppPasswordList {
  items: AppPassword[]
  /** Address and account name to type into the other app. */
  serverUrl: string
  username: string
}

/** The only answer that ever carries the password. */
export interface CreatedAppPassword {
  id: string
  name: string
  createdAt: string
  password: string
}

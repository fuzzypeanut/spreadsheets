// Integration boundaries. FuzzyPeanut supplies production implementations of
// these interfaces; this app ships replaceable local adapters for development.
import type { Op, WorkbookJSON, CommentThread } from '../model/types';
import type { ChangeEvent, Workbook } from '../model/workbook';
import type { Rect } from '../engine/types';
import type { Source } from '../model/shown';

/** Cells or a chart of a workbook that other applications show. */
export interface ShownElsewhere {
  id: string;
  source: Source;
  /** Unsure: rows or columns may have moved in a way that the range could not follow. A person has to choose it again. */
  state: 'ready' | 'large' | 'gone' | 'unsure';
}

export interface User {
  id: string;
  name: string;
  color?: string;
}

/** Who is signed in. FuzzyPeanut owns authentication; the app only reads this. */
export interface IdentityService {
  currentUser(): Promise<User>;
}

export interface DocumentInfo {
  id: string;
  title: string;
  updatedAt: number;
}

/** Workbook storage. */
export interface PersistenceService {
  list(): Promise<DocumentInfo[]>;
  load(id: string): Promise<WorkbookJSON | null>;
  save(id: string, doc: WorkbookJSON): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface Presence {
  user: User;
  sheetId: string;
  row: number;
  col: number;
  range?: Rect;
}

/** A live editing session for one document. Ops are the model's serializable operations. */
export interface CollabSession {
  send(ops: Op[]): void;
  updatePresence(p: Omit<Presence, 'user'>): void;
  leave(): void;
}

export interface CollaborationHandlers {
  onOps(ops: Op[], from: User): void;
  onPresence?(all: Presence[]): void;
  canReceive?(): boolean;
  onAccess?(level:AccessLevel|null): void;
  onSnapshot?(snapshot:WorkbookJSON): void;
  rebaseCells?(ops:Extract<Op,{t:'cell'}>[],base:WorkbookJSON):boolean;
}

export interface CollaborationService {
  join(docId: string,user: User,handlers: CollaborationHandlers): CollabSession;
}

export interface Revision {
  id: string;
  docId: string;
  label: string;
  author: string;
  createdAt: number;
}

/** Named snapshots of a document. */
export interface RevisionService {
  /** Whether the document listed last has no space for a version from before a large change. */
  paused?: boolean;
  /** Whether the document listed last has versions before the listed ones. */
  more?: boolean;
  /** The newest versions, or the next ones before the version `before`. */
  list(docId: string, before?: string): Promise<Revision[]>;
  create(docId: string, snapshot: WorkbookJSON, label: string, author: string): Promise<Revision>;
  get(docId: string, revisionId: string): Promise<WorkbookJSON | null>;
  /** Nothing when `ready` refuses. The workbook that is open then stays the base of the next save. */
  restore?(docId: string, revisionId: string, ready: () => boolean): Promise<WorkbookJSON | undefined>;
}

export type AccessLevel = 'owner' | 'editor' | 'commenter' | 'viewer';

export interface Member {
  principal: string; // user or group identifier from FuzzyPeanut
  role: AccessLevel;
}

/** Sharing and permissions. Enforcement happens on the FuzzyPeanut side; the editor adapts its UI. */
export interface SharingService {
  access(docId: string): Promise<AccessLevel>;
  members(docId: string): Promise<Member[]>;
  setMember(docId: string, principal: string, role: AccessLevel | null): Promise<void>;
}

/** Threaded cell comments. */
export interface CommentsService {
  list(sheetId: string): CommentThread[];
  add(sheetId: string, row: number, col: number, text: string): CommentThread;
  reply(sheetId: string, threadId: string, text: string): void;
  setResolved(sheetId: string, threadId: string, resolved: boolean): void;
  remove(sheetId: string, threadId: string): void;
}

export interface DiscussionMessage { id:string; author:string; text:string; createdAt:string }
export interface DiscussionThread extends DiscussionMessage { anchor:Rect; resolved:boolean; replies:DiscussionMessage[] }
export type DiscussionChange =
  | {action:'add'; sheet:string; anchor:Rect; text:string}
  | {action:'reply'; thread:string; text:string}
  | {action:'resolve'; thread:string; resolved:boolean};
export interface DiscussionsService {
  list(workbook:string,sheet:string):Promise<DiscussionThread[]>;
  change(workbook:string,change:DiscussionChange):Promise<void>;
}

export interface FidelityReport {
  /** Features that were dropped or changed. */
  lost: string[];
  /** Notes about approximations. */
  notes: string[];
}

export interface ImportResult {
  doc: WorkbookJSON;
  report: FidelityReport;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  report: FidelityReport;
}

export interface FileFormat {
  id: 'xlsx' | 'csv' | 'tsv' | 'json';
  label: string;
  extensions: string[];
  canImport: boolean;
  canExport: boolean;
}

export interface ImportExportService {
  formats: FileFormat[];
  importFile(file: File): Promise<ImportResult>;
  exportWorkbook(wb: Workbook, format: FileFormat['id'], sheetId?: string): Promise<ExportResult>;
}

type WorkbookDraft = {revision:number;content:WorkbookJSON};

export type ThemeChoice = 'system' | 'light' | 'dark';
/** The member's theme in a hosted editor. "system" follows the workspace theme. */
export interface ThemeService {
  choice(): ThemeChoice;
  current(): 'light' | 'dark';
  set(choice: ThemeChoice): void;
  subscribe(changed: () => void): void;
}

/** Everything the editor needs from its host. */
export interface Services {
  theme?: ThemeService;
  native?: boolean;
  /** True when a failed save may succeed unchanged later, so the editor retries it. */
  transient?(error: unknown): boolean;
  discussions?: DiscussionsService;
  localDraft?(id:string,onError:(failed:boolean)=>void):{
    remember(snapshot:()=>WorkbookJSON):void;
    confirmed():void;
    close():void;
    recovery():Promise<(WorkbookDraft & {discard():Promise<void>}) | undefined>;
    revision():number|undefined;
  };
  /**
   * Keeps what other applications show of the workbook as new as the workbook. `settled` answers with the open workbook
   * while it is exactly the saved one and this member may edit it.
   */
  shown?(id:string,settled:()=>Workbook|undefined):{
    changed(event:ChangeEvent):void;
    /** Around a save: what changed before `saving` is stored when `saved` is called. */
    saving():void;
    saved():void;
    /** The workbook was replaced by another content. */
    reset():void;
    /** Ends when everything is stored, or cannot be stored now. */
    renew():Promise<void>;
    close():void;
    list():Promise<ShownElsewhere[]>;
    choose(id:string,source:Source):Promise<'stored'|'changed'|'later'|'large'>;
    remove(id:string):Promise<void>;
  };
  createWorkbook?(doc: WorkbookJSON): Promise<void>;
  navigateWorkbook?(id: string): boolean;
  returnToLibrary?(): boolean;
  identity: IdentityService;
  persistence: PersistenceService;
  collaboration: CollaborationService | null;
  revisions: RevisionService;
  sharing: SharingService | null;
  files: ImportExportService;
  comments: (wb: Workbook) => CommentsService;
}

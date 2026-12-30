export const state = {
  currentPage:  'home',
  activeCircle: '',
  user:         null,
  accessDenied: false,
  isAdmin:      false,
  circles:      [],
  needsOnboarding: false,
  googleAccessToken: ''
};

export const authFlowState = {
  busy: false
};

export const eventsState = {
  upcoming: [],
  past: [],
  targetEventId: ''
};

export const feedState = {
  livePosts:   [],   // newest page, kept live
  syncedPosts: [],   // that page as the server last confirmed it
  olderPosts:  [],   // everything else on screen
  filter:      'all',
  savedPosts:  [],
  savedPostsLoaded: false,
  unsubscribe: null,
  hasMore:     false,
  loadingMore: false,
  lastDoc:     null,
  openComments: {},
  targetPostId: '',
  pendingTargetScroll: false
};

export const membersState = {
  members: [],
  targetMemberId: ''
};

export const adminState = {
  allowlist:    [],
  usersByEmail: {},
  nudge:        {}
};

export const messagesState = {
  members:                 [],
  conversations:           [],
  membersStatus:           'loading',
  conversationsStatus:     'loading',
  activePeerId:            null,
  activeConversationId:    null,
  // Messages loaded this session, by conversation id, so going back to a
  // chat shows it at once. See openThread in pages/messages.js.
  threads:                 {},
  totalUnread:             0,
  unsubscribeConversations: null,
  unsubscribeThread:        null,
  unsubscribePeer:          null
};

// Drive attachment state for compose box
export const driveAttachment = {
  fileUrl:  '',
  fileName: '',
  iconUrl:  ''
};

export const shellState = {
  unsubscribeHome: null,
  unsubscribeOnline:  null,
  unsubscribeUserDoc: null,
  presenceTimer:      null
};

export const resetMessagesState = function(fullReset) {
  if (messagesState.unsubscribeThread) {
    messagesState.unsubscribeThread();
    messagesState.unsubscribeThread = null;
  }

  if (messagesState.unsubscribePeer) {
    messagesState.unsubscribePeer();
    messagesState.unsubscribePeer = null;
  }

  messagesState.activePeerId = null;
  messagesState.activeConversationId = null;

  if (fullReset !== false) {
    messagesState.threads = {};
    messagesState.membersStatus = 'loading';
    messagesState.conversationsStatus = 'loading';
    if (messagesState.unsubscribeConversations) {
      messagesState.unsubscribeConversations();
      messagesState.unsubscribeConversations = null;
    }

    messagesState.members = [];
    messagesState.conversations = [];
    messagesState.totalUnread = 0;
  }
};

export const resetShellRealtime = function() {
  if (shellState.unsubscribeHome) shellState.unsubscribeHome();
  shellState.unsubscribeHome = null;
  notificationsState.notifications = [];
  notificationsState.unreadCount = 0;
  if (feedState.unsubscribe) feedState.unsubscribe();
  feedState.unsubscribe = null;
  resetResourcesState();
  if (shellState.unsubscribeOnline) {
    shellState.unsubscribeOnline();
    shellState.unsubscribeOnline = null;
  }

  if (shellState.unsubscribeUserDoc) {
    shellState.unsubscribeUserDoc();
    shellState.unsubscribeUserDoc = null;
  }

  if (shellState.presenceTimer) {
    window.clearInterval(shellState.presenceTimer);
    shellState.presenceTimer = null;
  }

  if (notificationsState.unsubscribe) {
    notificationsState.unsubscribe();
    notificationsState.unsubscribe = null;
  }

  if (briefingsState.unsubscribeNotifier) {
    briefingsState.unsubscribeNotifier();
    briefingsState.unsubscribeNotifier = null;
  }
};

export const resetProjectDetailState = function() {
  if (projectsState.detailUnsubscribe) {
    projectsState.detailUnsubscribe();
    projectsState.detailUnsubscribe = null;
  }

  if (projectsState.commentsUnsubscribe) {
    projectsState.commentsUnsubscribe();
    projectsState.commentsUnsubscribe = null;
  }

  if (projectsState.filesUnsubscribe) {
    projectsState.filesUnsubscribe();
    projectsState.filesUnsubscribe = null;
  }

  if (projectsState.tasksUnsubscribe) {
    projectsState.tasksUnsubscribe();
    projectsState.tasksUnsubscribe = null;
  }

  if (projectsState.activityUnsubscribe) {
    projectsState.activityUnsubscribe();
    projectsState.activityUnsubscribe = null;
  }

  projectsState.detailProject = null;
  projectsState.detailComments = [];
  projectsState.detailFiles = [];
  projectsState.detailTasks = [];
  projectsState.detailActivity = [];
};

export const briefingsState = {
  briefings:   [],
  unsubscribe: null,
  unsubscribeNotifier: null,
  hasUnread: false,
  // Per-briefing story reactions: { [briefingId]: { counts: {storyKey: n}, mine: {storyKey: true} } }
  reactions: {},
  reactionUnsubs: {}
};

export const projectsState = {
  projects:           [],
  unsubscribe:        null,
  activeProjectId:    null,
  detailUnsubscribe:  null,
  commentsUnsubscribe: null,
  filesUnsubscribe:   null,
  sidebarUnsubscribe: null,
  editingProjectId:   null,
  detailProject:      null,
  detailComments:     [],
  detailFiles:        [],
  detailTasks:        [],
  tasksUnsubscribe:   null,
  taskFilter:         'all',
  taskView:           null,
  detailActivity:     [],
  activityUnsubscribe: null
};

export const resourcesState = {
  resources:      [],
  unsubscribe:    null,
  filter:         'all',
  searchQuery:    '',
  savedResources: []
};

export const resetResourcesState = function() {
  if (resourcesState.unsubscribe) {
    resourcesState.unsubscribe();
    resourcesState.unsubscribe = null;
  }
  resourcesState.resources = [];
  resourcesState.filter = 'all';
};

export const notificationsState = {
  notifications: [],
  unsubscribe:   null,
  unreadCount:   0
};

// Circles page: set by the sidebar's "+ New Circle" link so the page opens
// with the create form showing.
export const circlesState = {
  openCreate: false
};

export const pickerState = {
  context: 'feed',
  projectId: null
};

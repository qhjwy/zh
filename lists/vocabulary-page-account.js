"use strict";

const accountLink = document.querySelector("#hsk-account-link");
const connectionStatus = document.querySelector("#account-connection");
const accountAvatar = document.querySelector("#account-avatar");
const accountIcon = accountLink?.querySelector("svg");
const { bindLoginLink, updateAccountAvatar } = window.vocabularyListUi ?? {};

if (!accountLink || !connectionStatus || !accountAvatar || !accountIcon) {
  throw new Error("Vocabulary page account controls are missing.");
}
if (typeof bindLoginLink !== "function" || typeof updateAccountAvatar !== "function") {
  throw new Error("Vocabulary page account helpers are unavailable.");
}

bindLoginLink(accountLink);

function showAccountError(error) {
  console.error("Could not check Supabase session:", error);
  connectionStatus.textContent = "检查失败";
  accountLink.title = "Could not check sign-in status.";
  accountLink.setAttribute("aria-label", "Could not check sign-in status.");
  accountLink.classList.add("has-auth-error");
}

function updateAccount(session) {
  const isSignedIn = Boolean(session);
  updateAccountAvatar({
    avatar: accountAvatar,
    icon: accountIcon,
    isSignedIn,
    imageUrl: document.body.dataset.profileImage
  });
  connectionStatus.textContent = isSignedIn ? "" : "登录";
  accountLink.classList.toggle("is-authenticated", isSignedIn);
  accountLink.classList.remove("has-auth-error");
  accountLink.title = isSignedIn ? `Signed in as ${session.user.email}` : "登录";
  accountLink.setAttribute(
    "aria-label",
    isSignedIn ? `Account: ${session.user.email}` : "登录"
  );
}

const supabase = window.supabase;
if (!supabase?.createClient) {
  showAccountError(new Error("Supabase client failed to load."));
} else {
  const client = supabase.createClient(
    document.body.dataset.supabaseUrl,
    document.body.dataset.supabaseKey
  );
  client.auth.onAuthStateChange((_event, session) => {
    window.setTimeout(() => updateAccount(session), 0);
  });
  client.auth.getSession().then(({ data, error }) => {
    if (error) throw error;
    updateAccount(data.session);
  }).catch(showAccountError);
}

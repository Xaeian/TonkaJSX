// scripts/ui/Login.jsx

/**
 * Login dropdown under a trigger Button, driven by a `session` such as `createSession` makes:
 * `login(user, pass)`, `logout()`, and `onChange(fn)` reporting `{status, user, httpStatus}`.
 * Signed in, the trigger names the user and a click on it signs out.
 * `card` stands the form alone in the middle of the page, for a page that is only a sign-in.
 * A failed try says why by `httpStatus`: 401 a wrong name or password, 429 too many tries,
 * `null` no answer at all; any other value, a missing one included, gives `failLabel`.
 *
 * Mutators: .open() shows the form with the cursor in it, for a page with nothing before a login
 *
 * @param {object} props
 * @param {object} props.session
 * @param {boolean} [props.card]
 * @param {string} [props.userLabel="Username"]
 * @param {string} [props.passLabel="Password"]
 * @param {string} [props.signInLabel="Login"]
 * @param {string} [props.signOutLabel="Logout"]
 * @param {string} [props.wrongLabel="Wrong username or password"]
 * @param {string} [props.offlineLabel="No answer from the server"]
 * @param {string} [props.busyLabel="Too many tries, wait a moment"]
 * @param {string} [props.failLabel="Login failed"]
 */
const Login = ({
  session, card, userLabel = "Username", passLabel = "Password", signInLabel = "Login",
  signOutLabel = "Logout", wrongLabel = "Wrong username or password",
  offlineLabel = "No answer from the server", busyLabel = "Too many tries, wait a moment",
  failLabel = "Login failed", class: className, ...rest
}) => {
  let logged = false;
  function submit() {
    const user = userIn.value.trim();
    const pass = passIn.value;
    if(!user || !pass) return;
    session.login(user, pass);
  }
  // Why a try failed, by the server's answer to it
  function reason(httpStatus) {
    if(httpStatus === 401) return wrongLabel;
    if(httpStatus === 429) return busyLabel;
    if(httpStatus === null) return offlineLabel;
    return failLabel;
  }
  const userIn = (
    <Input ghost size="sm" icon="person" placeholder={userLabel}
      onEnter={() => passIn.focus()} />
  );
  const passIn = (
    <PasswordInput ghost size="sm" icon="key" placeholder={passLabel} onEnter={submit} />
  );
  const focus = () => (userIn.value ? passIn : userIn).focus();
  const errorEl = <div class="login-error"></div>;
  const panel = (
    <div class="login-panel" hidden={!card}>
      <stack gap="no" class="login-fields">{userIn}{passIn}{errorEl}</stack>
      <button class="login-submit" onClick={submit}>
        <Icon name="login" />
      </button>
    </div>
  );
  const btn = !card && (
    <Button icon="lock" onClick={() => { if(logged) session.logout(); else panel.toggle(); }}>
      {signInLabel}
    </Button>
  );
  const el = <div {...rest} class={["login", card && "login-card", className]}>{btn}{panel}</div>;

  if(card) el.open = focus;
  else {
    UI.overlay(panel, { portal: false, dismiss: (e) => !btn.contains(e.target), onOpen: focus });
    el.open = panel.open;
  }
  function showLogged(username) {
    logged = true;
    userIn.value = "";
    passIn.value = "";
    errorEl.textContent = "";
    if(card) return;
    panel.close();
    btn.icon = "person";
    btn.label = username;
    btn.title = signOutLabel;
    btn.classList.add("login-logged");
  }
  function showAnon() {
    logged = false;
    errorEl.textContent = "";
    if(card) return;
    btn.icon = "lock";
    btn.label = signInLabel;
    btn.title = null;
    btn.classList.remove("login-logged");
  }
  session.onChange((state) => {
    if(state.status === "auth") showLogged(state.user.username);
    else if(state.status === "anon") showAnon();
    else if(state.status === "error") errorEl.textContent = reason(state.httpStatus);
  });
  return el;
};

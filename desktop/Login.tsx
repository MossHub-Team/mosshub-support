import {useId,useState,type FormEvent} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {Eye,EyeOff} from 'lucide-react'
export function Login({done}:{done:(id:string,email:string)=>void}){
 const formId=useId(), strongLogin=false,googlePending=false
 const [email,setEmail]=useState(''),[password,setPassword]=useState(''),[totp,setTotp]=useState(''),[formError,setFormError]=useState('')
 const [needsMfa,setNeedsMfa]=useState(false),[showPassword,setShowPassword]=useState(false),[submitting,setSubmitting]=useState(false)
 async function submit(ev:FormEvent){
 ev.preventDefault();if(submitting)return;setSubmitting(true);setFormError('')
 try{const id=await invoke<string>('login',{account:email.trim(),password,totp});setPassword('');setTotp('');done(id,email.trim())}
 catch(e){if(e==='mfa_required')setNeedsMfa(true);else setFormError(e==='OFFLINE'?'无法连接服务':'登录失败，请检查账户和验证码')}
 finally{setSubmitting(false)}
 }
 return <section className="mh-login"><div className="mh-login-card">
          <form
            className="mh-login-form mh-local-enter"
            aria-busy={submitting}
            onSubmit={(event) => void submit(event)}
          >
            <div className="mh-field">
              <label htmlFor={`${formId}-email`}>邮箱</label>
              <input
                id={`${formId}-email`}
                name="email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setNeedsMfa(strongLogin);
                  setTotp("");
                }}
                required
                disabled={submitting || googlePending}
              />
            </div>
            <div className="mh-field">
              <label htmlFor={`${formId}-password`}>密码</label>
              <div className="mh-login-password">
                <input
                  type={showPassword ? "text" : "password"}
                  id={`${formId}-password`}
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    setNeedsMfa(strongLogin);
                    setTotp("");
                  }}
                  required
                  disabled={submitting || googlePending}
                />
                <button
                  type="button"
                  className="mh-login-eye"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  aria-pressed={showPassword}
                  aria-controls={`${formId}-password`}
                  onClick={() => setShowPassword((visible) => !visible)}
                  disabled={submitting || googlePending}
                >
                  {showPassword ? <EyeOff size={20} /> : <Eye size={20} />}
                </button>
              </div>
            </div>
            {needsMfa && (
              <div className="mh-field mh-login-verification">
                <label htmlFor={`${formId}-otp`}>双重验证</label>
                <input
                  id={`${formId}-otp`}
                  name="one-time-code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={totp}
                  onChange={(event) => setTotp(event.target.value)}
                  placeholder="输入验证器中的 6 位代码"
                  required
                  autoFocus
                  disabled={submitting || googlePending}
                />
              </div>
            )}
            {formError && (
              <p className="mh-error" role="alert">
                {formError}
              </p>
            )}
            <button
              type="submit"
              className="mh-button mh-primary"
              disabled={submitting || googlePending}
            >
              {submitting && <span className="mh-ring" aria-hidden="true" />}
              {submitting ? "正在登录…" : needsMfa ? "验证并登录" : "登录"}
            </button>
          </form>
</div></section>}

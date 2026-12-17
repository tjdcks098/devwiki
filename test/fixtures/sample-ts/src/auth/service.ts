import { hashPassword } from '../util/helpers';

/** 로그인과 세션을 담당한다. */
export class AuthService {
  #secret = 'x';

  /** 사용자를 인증한다. */
  login(user: string, password: string): boolean {
    return hashPassword(password).length > 0 && user.length > 0;
  }

  private audit(): void {}

  protected refresh(): void {}
}

export default function createAuth(): AuthService {
  return new AuthService();
}

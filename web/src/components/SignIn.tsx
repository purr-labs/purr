import type { ReactNode } from "react";
import { SignInOptions } from "./SignInOptions.tsx";
import styles from "./SignIn.module.css";

export const SignIn = (): ReactNode => {
  return (
    <main className={styles["signin-container"]} aria-label="Sign in to GitHub">
      <div className={styles["signin-card"]}>
        <div className={styles["signin-header"]}>
          <h2>Sign in to GitHub</h2>
          <p>Choose how purr connects to GitHub.</p>
        </div>
        <SignInOptions />
      </div>
    </main>
  );
};

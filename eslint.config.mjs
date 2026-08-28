import eslintConfigPrettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/.next/**", "**/dist/**", "**/coverage/**", "**/drizzle/meta/**"],
  },
  tseslint.configs.recommended,
  eslintConfigPrettier,
);

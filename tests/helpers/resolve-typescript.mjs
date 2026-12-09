import { registerHooks } from "node:module";
import { extname } from "node:path";

// Production bundles extensionless TypeScript imports with Vite.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith(".") && !extname(specifier)) {
			try {
				return nextResolve(specifier + ".ts", context);
			} catch (error) {
				if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
			}
		}
		return nextResolve(specifier, context);
	},
});

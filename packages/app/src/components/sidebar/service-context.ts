import { createContext, useContext } from "react";
export type ServiceScope = string | null;
export const ServiceContext = createContext<(scope: ServiceScope) => void>(() => {});
export const useServiceManager = () => useContext(ServiceContext);

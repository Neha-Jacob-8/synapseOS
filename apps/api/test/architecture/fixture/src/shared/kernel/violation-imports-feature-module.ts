// VIOLATION: the kernel depending on a feature module. The kernel is imported
// by every domain layer in the system; one edge like this makes it a cycle hub.
import { AlphaUseCase } from '../../modules/alpha/alpha.module';

export const brokenHelper = (useCase: AlphaUseCase): string => useCase.execute('x').id;

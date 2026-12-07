"""Feature modules. Each is a package with four layers —

    domain/          entities and rules; imports only synapseos.kernel
    application/     use cases and ports; its own domain, kernel, other modules' ROOTS
    infrastructure/  adapters implementing the ports (database, HTTP clients)
    interface/       HTTP routers and request/response models

— and a root `__init__.py` that is the module's published contract: the only
thing another module may import. import-linter enforces all of it.
"""
